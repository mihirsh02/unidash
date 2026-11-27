import { API_PATH } from '../config.js'
import { withBackground } from './background.js'
import { ACCEPT_JSON, jsonOrNull } from './http.js'

/**
 * The API's own health and performance — UniDash watching itself.
 *
 * Everything else in this dashboard reads Prometheus about other machines.
 * These two read the API process that serves it: how much memory it is
 * holding, whether its database is answering and how fast, and which of its
 * own routes has become slow. A monitoring tool that cannot say how it is
 * doing is asking you to trust it on nothing.
 *
 * `/api/health` is unauthenticated (a probe has to reach it before anyone
 * signs in). `/api/performance` and `/api/database` are admin-only, and
 * `/api/metrics` refuses anything that is not a direct loopback scrape or an
 * admin session — request counts by route, connection counts and table sizes
 * are all a map of the service.
 */

/**
 * @param isAnswer  (response, body) -> true for a failing status whose body
 *                  is nonetheless the answer, which is then returned
 */
async function get(path, signal, { background = true, isAnswer = null } = {}) {
  const response = await fetch(`${API_PATH}${path}`, {
    signal,
    credentials: 'same-origin',
    // Polled while the Monitoring stack tab is open, which it can be for as
    // long as a wall display is left alone - so none of these renews the
    // session.
    // The audit log is the exception: it is read because somebody asked.
    headers: withBackground(ACCEPT_JSON, background),
  })
  if (!response.ok) {
    const body = await jsonOrNull(response)
    if (isAnswer?.(response, body)) return body
    // The body is usually {"detail": "..."} and that sentence is the most
    // useful thing to show; fall back to the status line when it is not -
    // a proxy error page, say.
    throw new Error(body?.detail || `${response.status} ${response.statusText}`)
  }
  return response.json()
}

// A 503 carrying the health report is still the report. The API answers 503
// when its targets directory is not writable or its inventory cannot be read
// (backend app/api/system.py), with the full body saying which - and read as
// a failure, the stack tab called the API "down" with "503" beside it, and the
// "Targets writable: NO" row that names the first of those faults could
// never be drawn. An unreadable inventory is left a failure: the tab has
// no row that would say so, and "up" with nothing wrong on it would be worse
// than "down".
export const fetchApiHealth = (signal) =>
  get('/health', signal, {
    isAnswer: (response, body) =>
      response.status === 503 && body?.status === 'degraded' && body.inventory_readable !== false,
  })
export const fetchApiPerformance = (signal) => get('/performance', signal)
export const fetchDatabase = (signal) => get('/database', signal)
/** Admin-only: the backup scheduler's status file - last backup, sizes, next run, drill, downtime. */
export const fetchBackups = (signal) => get('/backups', signal)
/** Admin-only: the settings in effect and what is wrong with them (secrets redacted). */
export const fetchConfig = (signal) => get('/config', signal)
/** Admin-only: the last errors browsers reported (app/api/client_errors.py), newest first. */
export const fetchClientErrors = (signal) => get('/client-errors', signal)

/**
 * Admin-only: a page of the audit log, newest first. `query` is
 * { limit, offset, actor, action, since } - empty ones are left out - and
 * the answer is { total, limit, offset, actions, entries }.
 */
export function fetchAudit(query, signal) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query || {})) {
    if (value != null && value !== '') params.set(key, String(value))
  }
  const qs = params.toString()
  return get(`/audit${qs ? `?${qs}` : ''}`, signal, { background: false })
}

/** Where a local Prometheus scrapes this service. Shown, not fetched. */
export const METRICS_PATH = `${API_PATH}/metrics`

/**
 * The outside watchers as the Monitoring stack tab lists them, from the rows of
 * unidash_outside_watcher_seen_timestamp_seconds: `{ id, name, seen }`, seen
 * in Unix seconds, the most recently heard first.
 */
export function watchersOf(rows = []) {
  return rows
    .map((r) => ({
      id: r.metric?.server_id || '',
      name: r.metric?.server_name || r.metric?.server_id || '?',
      seen: r.value,
    }))
    .sort((a, b) => b.seen - a.seen || a.name.localeCompare(b.name))
}

/** POST one of the "send it now" routes; the API's answer, or its reason as the error. */
async function sendNow(path, signal) {
  const response = await fetch(`${API_PATH}${path}`, {
    method: 'POST',
    signal,
    credentials: 'same-origin',
    headers: ACCEPT_JSON,
  })
  const body = await jsonOrNull(response)
  if (!response.ok) throw new Error(body?.detail || `${response.status} ${response.statusText}`)
  return body
}

/**
 * Admin-only: post a weekly digest of the last 7 days to Cliq now
 * (backend/app/digest.py). Resolves to `{ delivered, reason?, status? }` -
 * `delivered: false` with a reason when the API only logged it (a dry run,
 * or no webhook configured).
 */
export const sendDigest = (signal) => sendNow('/digest/send', signal)

/**
 * Admin-only: post last month's availability report to Cliq now
 * (backend/app/monthly.py). The same answer as sendDigest's.
 */
export const sendMonthlyReport = (signal) => sendNow('/reports/monthly/send', signal)
