// ---------------------------------------------------------------------------
// Client for the Prometheus HTTP API
// ---------------------------------------------------------------------------
// Every request goes through the same-origin UniDash API rather than
// straight at the /prom proxy, which nginx will not serve without a session,
// so no CORS setup is needed on the Prometheus side. There is one
// Prometheus; it holds every server in the fleet.
//
// Reference: https://prometheus.io/docs/prometheus/latest/querying/api/
// ---------------------------------------------------------------------------

// With its extension, so the module also loads under plain Node for tests/.
import { API_PATH } from '../config.js'
import { SIGNED_OUT, reportUnauthorized } from './unauthorized.js'
import { withBackground } from './background.js'
import { ACCEPT_JSON, JSON_HEADERS, jsonOrNull, send, urlWith } from './http.js'
import { normalizeAlertBase } from './alertmanager.js'

/** Thrown for every failure so callers can show one consistent message. */
export class PrometheusError extends Error {
  constructor(message, { status = null, cause = null, signedOut = false } = {}) {
    super(message)
    this.name = 'PrometheusError'
    this.status = status
    this.cause = cause
    // Passed by every 401 site and used to be dropped here, so nothing could
    // tell "signed out" from any other failure without matching the message.
    this.signedOut = signedOut
  }
}

/** A 401: reported, so the session is re-checked, and said in words. */
function signedOut() {
  reportUnauthorized()
  return new PrometheusError(SIGNED_OUT, { status: 401, signedOut: true })
}

async function api(path, params, signal, background = true) {
  // Through the UniDash API, not straight at the /prom proxy. nginx will not
  // proxy /prom without a session, because every series Prometheus holds
  // carries an `instance` label and that is host:port - but the charts and the
  // temperatures are the readable half of the dashboard and should not need an
  // account. Routing them through the API means a signed-out browser gets the
  // numbers with the machine-naming labels removed (backend/app/redact.py)
  // rather than a 401.
  const response = await send(
    urlWith(`${API_PATH}/prom${path}`, params),
    // Marked as the page's own doing unless a caller says a person asked for
    // it - see lib/background.js. Nearly every read here is a poll.
    { headers: withBackground(ACCEPT_JSON, background), signal },
    (err) => new PrometheusError('Cannot reach Prometheus', { cause: err })
  )
  // Prometheus returns its own JSON envelope on 4xx as well, so try to read it
  // before falling back to the bare status code.
  const body = await jsonOrNull(response)
  if (!response.ok) {
    // A dev-proxy hop turns "connection refused" into a bare 5xx with no
    // Prometheus envelope, which would otherwise surface as an opaque
    // "HTTP 502". Name the unreachable target instead.
    if (!body && response.status >= 502 && response.status <= 504) {
      throw new PrometheusError('Cannot reach Prometheus', { status: response.status })
    }
    // nginx now requires a session before it will proxy /prom at all, because
    // every series Prometheus holds carries its instance label and that is
    // host:port. A signed-out browser therefore gets a 401 here, which is not
    // a fault to report - it is the answer.
    if (response.status === 401) throw signedOut()
    const detail = body?.error || `HTTP ${response.status}`
    throw new PrometheusError(detail, { status: response.status })
  }
  if (body?.status !== 'success') {
    throw new PrometheusError(body?.error || 'Query failed', { status: response.status })
  }
  return body.data
}

// --- Queries ----------------------------------------------------------------

// `background` false is for a query somebody asked for by hand (the PromQL
// explorer); everything the refresh clock asks is background, the default.
export function queryInstant(promql, time, signal, { background = true } = {}) {
  const at = time ?? Math.floor(Date.now() / 1000)
  return api('/query', { query: promql, time: String(at) }, signal, background)
}

/**
 * Several instant queries in one HTTP request.
 *
 * Prometheus answers one query per request, so the UniDash API fans a batch
 * out over its local link and returns the answers keyed as sent (backend/
 * app/prom.py). Each value is the same envelope Prometheus would have
 * returned, so normalizeInstant applies unchanged. A query that fails
 * resolves to its error envelope rather than failing the batch: one bad
 * expression must not blank a whole panel.
 */
export function queryBatch(queries, time, signal, { background = true } = {}) {
  return postBatch({ queries, time: time ?? Math.floor(Date.now() / 1000) }, signal, background)
}

/**
 * Several range queries in one HTTP request - the charts' version of
 * queryBatch, through the same route.
 *
 * `ranges` maps each key to `{ query, start, end, step }`, the four things
 * queryRange takes. The API applies to each member every check the single
 * range route makes (backend/app/prom.py), so a chart reads the same series
 * either way; what changes is that a server page's dozen charts are one
 * request a tick rather than twelve, and one read each against the rate
 * limit exactly as before. Same answer shape as queryBatch: `data` holds each
 * member's matrix, and a member that failed is an empty slice with its
 * message in `errors`.
 */
/**
 * A chart's rate window, stretched to its step. The queries say [5m]; over a
 * week a chart's points are ~2 hours apart, and a 5-minute window at each
 * would read one slice in twenty-four and miss every spike between them.
 * [step] makes each point the average of everything since the one before.
 */
export const widenRate = (promql, step) => (step > 300 ? promql.replace(/\[5m([\]:])/g, `[${Math.round(step)}s$1`) : promql)

export function queryRangeBatch(ranges, signal, { background = true } = {}) {
  const body = {}
  for (const [key, { query, start, end, step }] of Object.entries(ranges)) {
    body[key] = { query: widenRate(query, step), start, end, step: String(step) }
  }
  return postBatch({ ranges: body }, signal, background)
}

const apiUnreachable = (err) => new PrometheusError('Cannot reach the UniDash API', { cause: err })

async function postBatch(payload, signal, background) {
  const response = await send(
    `${API_PATH}/prom/batch`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: withBackground(JSON_HEADERS, background),
      body: JSON.stringify(payload),
      signal,
    },
    apiUnreachable
  )
  if (response.status === 401) throw signedOut()
  if (!response.ok) throw new PrometheusError(`HTTP ${response.status}`, { status: response.status })
  const body = await response.json()
  // One envelope per key. A member that failed gets an empty slice and its
  // message in `errors`, keyed like the data, so a panel can mark the one
  // row that is missing and still show the rest. `error` is the first of
  // them, for callers that only want to know whether anything went wrong.
  const out = {}
  const errors = {}
  for (const [k, env] of Object.entries(body)) {
    if (env?.status === 'success') out[k] = env.data
    else {
      out[k] = { result: [] }
      errors[k] = env?.error || 'Query failed'
    }
  }
  return { data: out, errors, error: Object.values(errors)[0] || null }
}

export function queryRange(promql, { start, end, step }, signal, { background = true } = {}) {
  return api(
    '/query_range',
    { query: widenRate(promql, step), start: String(start), end: String(end), step: String(step) },
    signal,
    background
  )
}

// --- Status endpoints -------------------------------------------------------

/**
 * Active scrape targets, via the API rather than Prometheus directly: the API
 * strips each target to the five fields the panels read (backend/app/prom.py),
 * which is a sixth of the bytes Prometheus sends, every tick.
 */
export async function fetchTargets(signal) {
  const response = await send(
    `${API_PATH}/prom/targets`,
    // Asked on every tick of the refresh clock, never by a person.
    { credentials: 'same-origin', headers: withBackground(ACCEPT_JSON), signal },
    apiUnreachable
  )
  const body = await jsonOrNull(response)
  if (response.status === 401) throw signedOut()
  if (!response.ok) throw new PrometheusError(body?.detail || `HTTP ${response.status}`, { status: response.status })
  // A 2xx whose body did not parse leaves `body` null; reading `.data` off it
  // threw a TypeError past every caller's PrometheusError handling.
  if (!body) throw new PrometheusError('The UniDash API returned a malformed response')
  return body.data
}

export function fetchBuildInfo(signal) {
  return api('/buildinfo', null, signal)
}

// --- Alerts -----------------------------------------------------------------
// Prometheus evaluates the rules in prometheus/alert.rules.yml itself and
// keeps the result: every alert that is firing, and every one whose
// condition is true but whose `for:` has not yet elapsed ("pending"). That
// list exists whether or not Alertmanager is running, and it is a `for:`
// duration ahead of anything Alertmanager holds, so it is what the dashboard
// shows. Alertmanager's part is delivery - mail, chat, silences - and is
// layered on top (see alertmanager.js).

/** Every alert the rules currently hold: `state` is 'firing' or 'pending'. */
export function fetchRuleAlerts(signal) {
  return api('/alerts', null, signal).then((data) => data?.alerts || [])
}

/**
 * One stable identity for an alert: its labels, sorted. Prometheus gives its
 * own alerts no fingerprint, and the same labels are what Alertmanager hashes
 * for its, so this key is also how the two lists are matched up.
 */
export function alertKey(labels) {
  return Object.keys(labels || {})
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join('|')
}

/**
 * Flatten one rule alert into the shape the Active alerts panel renders -
 * the same shape alertmanager.js's normalizeAlert produces, so the two can
 * be merged and sorted together.
 *
 * `activeAt` is when the condition first became true, i.e. when the alert
 * went pending, so a firing alert's age here includes its `for:` wait.
 */
export function normalizeRuleAlert(alert) {
  return normalizeAlertBase(alert, {
    // The API supplies this when it has redacted the labels, because the
    // label it removes (`instance`) is often the only thing separating two
    // alerts - three machines filling their C: drive are identical without
    // it. Fall back to the labels when it is absent, which is what a
    // signed-in caller gets, since nothing was removed for them.
    fingerprint: alert?.fingerprint || alertKey(alert?.labels) || 'alert',
    startsAtKey: 'activeAt',
    state: alert?.state === 'pending' ? 'pending' : 'active',
  })
}

// ---------------------------------------------------------------------------
// Instances: `host:port`
// ---------------------------------------------------------------------------
// Prometheus writes the `instance` label as `host:port`, and for an IPv6 host
// as `[2001:db8::1]:9100` - the brackets are what make the last colon the
// port separator. Splitting on the last colon alone reads `[2001:db8::1]` as
// the host, brackets included, and a bare IPv6 host with no port would lose
// its final group entirely. These three helpers are the one place that rule
// lives; nothing else in the app touches an instance string with lastIndexOf.

/**
 * The host of an instance, without its port or IPv6 brackets: `10.0.0.5`
 * from `10.0.0.5:9100`, `2001:db8::1` from `[2001:db8::1]:9100`. A bare
 * IPv6 address (several colons, no brackets) is returned unchanged rather
 * than shorn of its last group.
 */
export function hostOf(instance) {
  const s = String(instance || '')
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    return end > 0 ? s.slice(1, end) : s.slice(1)
  }
  const colon = s.lastIndexOf(':')
  // No colon: a hostname alone. Several colons and no brackets: an IPv6
  // address with no port. Either way the whole string is the host.
  if (colon < 0 || s.indexOf(':') !== colon) return s
  return s.slice(0, colon)
}

/**
 * An instance as the current reader is allowed to see it.
 *
 * Only a super admin is shown exporter ports. The port names the service as
 * surely as the address names the machine - ":9182 answered, :9256 did not"
 * tells you what is running and where to knock - and that is not something a
 * viewer or a domain moderator has any use for.
 *
 * `hostOf` also drops the brackets an IPv6 instance carries, which is right
 * here: `[fe80::1]` only needs them so a port can be appended, and there is
 * no port any more.
 */
export const maskPort = (instance, showPorts) =>
  showPorts ? String(instance || '') : hostOf(instance)

/** The port of an instance as a string, or '' when it carries none. */
export function portOf(instance) {
  const s = String(instance || '')
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    return end >= 0 && s[end + 1] === ':' ? s.slice(end + 2) : ''
  }
  const colon = s.lastIndexOf(':')
  if (colon < 0 || s.indexOf(':') !== colon) return ''
  return s.slice(colon + 1)
}

/**
 * `host:port` as Prometheus writes it, bracketing an IPv6 host. The inverse
 * of hostOf, and what the inventory uses to name a server's scrape targets
 * so they match the `instance` labels Prometheus stamps on them.
 */
export function withPort(host, port) {
  const h = String(host || '')
  // No host, no instance. A signed-out browser is sent rows with their
  // addresses and ports removed (backend/app/redact.py), and the old version
  // cheerfully composed those two absences into the string ":null", which then
  // appeared under every machine's name on the page.
  if (!h || port == null || port === '') return ''
  const bare = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
  return `${bare}:${port}`
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/** vector -> [{ metric, value, timestamp }] */
export function normalizeInstant(data) {
  return (data?.result || [])
    .map(({ metric, value }) => ({
      metric: metric || {},
      value: Number(value?.[1]),
      timestamp: Number(value?.[0]) * 1000,
    }))
    .filter((row) => Number.isFinite(row.value))
}

/** matrix -> [{ metric, points: [{ t, v }] }] */
export function normalizeRange(data) {
  return (data?.result || [])
    .map(({ metric, values }) => ({
      metric: metric || {},
      points: (values || [])
        .map(([t, v]) => ({ t: Number(t) * 1000, v: Number(v) }))
        // Prometheus renders staleness/NaN as the string "NaN"; drop those
        // points rather than letting them break the chart's min/max scan.
        .filter((p) => Number.isFinite(p.v)),
    }))
    .filter((series) => series.points.length > 0)
}

/**
 * Human-readable name for a series, preferring the labels that distinguish one
 * host or device from another.
 */
export function seriesName(metric, fallback = 'value') {
  if (!metric) return fallback
  // A temperature sensor names itself by the part it measures and its own
  // label - "CPU · Package id 0" - which is the whole of what a legend entry
  // for it needs to say.
  const sensor = metric.sensor
    ? metric.kind
      ? `${metric.kind.toUpperCase()} · ${metric.sensor}`
      : metric.sensor
    : null
  // volume/mountpoint/device/nic all name "which part of this server".
  const scope =
    sensor || metric.volume || metric.mountpoint || metric.device || metric.nic || metric.le || null
  // server_name is attached by the backend's file_sd labels, so prefer it over
  // the raw host:port instance.
  const host = metric.server_name || metric.instance || metric.job || metric.__name__
  if (host && scope) return `${host} · ${scope}`
  return host || scope || fallback
}
