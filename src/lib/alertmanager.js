// ---------------------------------------------------------------------------
// Client for the Alertmanager v2 API
// ---------------------------------------------------------------------------
// Read-only. Since 2026-09-14 the Active alerts panel lists what Prometheus's
// own rules hold (lib/prometheus.js fetchRuleAlerts), which is a `for:`
// duration ahead of Alertmanager and includes pending alerts. Alertmanager's
// answer is layered on top for the one thing only it knows: whether somebody
// has silenced an alert, or a bigger alert has inhibited it. It remains the
// delivery side - mail, chat and, later, browser push - and the dashboard
// keeps working when it is down.
//
// Reference: https://github.com/prometheus/alertmanager (api/v2/openapi.yaml)
// ---------------------------------------------------------------------------

// With its extension, so the module also loads under plain Node for tests/.
import { ALERTMANAGER_PATH, API_PATH } from '../config.js'
import { SIGNED_OUT, reportUnauthorized } from './unauthorized.js'
import { withBackground } from './background.js'
import { ACCEPT_JSON, jsonOrNull, send, urlWith } from './http.js'

class AlertmanagerError extends Error {
  constructor(message, { status = null } = {}) {
    super(message)
    this.name = 'AlertmanagerError'
    this.status = status
  }
}

/**
 * The shape the Active alerts panel renders, shared by an Alertmanager alert
 * (normalizeAlert below) and a Prometheus rule alert (prometheus.js
 * normalizeRuleAlert), so the two can be merged and sorted together.
 */
export function normalizeAlertBase(
  alert,
  { fingerprint: providedFingerprint = null, startsAtKey = 'startsAt', state = 'active' } = {}
) {
  const labels = alert?.labels || {}
  const annotations = alert?.annotations || {}
  const fingerprint =
    providedFingerprint ??
    alert?.fingerprint ??
    (labels.alertname ? `${labels.alertname}|${labels.instance || ''}` : 'alert')

  return {
    fingerprint,
    name: labels.alertname || 'alert',
    severity: (labels.severity || '').toLowerCase(),
    host: labels.server_name || labels.instance || null,
    instance: labels.instance || null,
    summary: annotations.summary || annotations.description || null,
    // The rule's line ("80%"), for the meta line under a summary that now
    // carries the reading itself ("memory at 97%"). null for rules without one.
    threshold: annotations.threshold || null,
    startsAt: alert?.[startsAtKey] ? new Date(alert[startsAtKey]).getTime() : null,
    state,
    labels,
  }
}

const unreachable = () => new AlertmanagerError('Cannot reach Alertmanager')

// Same as /prom: nginx wants a session before it will proxy this, and a
// signed-out browser is being answered, not failed.
function signedOut() {
  reportUnauthorized()
  return new AlertmanagerError(SIGNED_OUT, { status: 401, signedOut: true })
}

async function api(path, params, signal) {
  // Both reads here are polls: the alert list every tick, the status while
  // the admin panel's Monitoring stack tab is open. Neither may keep a session alive
  // (lib/background.js).
  const response = await send(
    urlWith(`${ALERTMANAGER_PATH}${path}`, params),
    { headers: withBackground(ACCEPT_JSON), signal },
    unreachable
  )

  if (!response.ok) {
    // A proxy hop turns "connection refused" into a bare 5xx — Vite answers
    // 500, nginx 502 — which would otherwise surface as an opaque status code.
    // Alertmanager not running is the normal state for anyone who has not set
    // it up, so name the service and let the panel say something useful.
    if (response.status >= 500) {
      throw new AlertmanagerError('Cannot reach Alertmanager', { status: response.status })
    }
    if (response.status === 401) throw signedOut()
    throw new AlertmanagerError(`HTTP ${response.status}`, { status: response.status })
  }

  try {
    return await response.json()
  } catch {
    throw new AlertmanagerError('Alertmanager returned a malformed response')
  }
}

/**
 * Everything Alertmanager currently holds.
 *
 * Silenced and inhibited alerts are included deliberately: a silence is a
 * decision someone made, and hiding it makes the dashboard disagree with
 * reality. They are rendered as muted rather than dropped.
 *
 * Through the UniDash API rather than the /alertmanager proxy, for the same
 * reason the charts are: nginx wants a session before it will proxy that
 * path, and the alerts are meant to be readable without one. The API strips
 * the address labels and the generatorURL on the way back; an alert keeps
 * `server_name`, which is the label this module prefers anyway.
 */
export async function fetchAlerts(signal) {
  const response = await send(
    urlWith(`${API_PATH}/alerts`),
    { credentials: 'same-origin', headers: withBackground(ACCEPT_JSON), signal },
    unreachable
  )
  if (!response.ok) {
    if (response.status === 401) throw signedOut()
    const body = await jsonOrNull(response)
    throw new AlertmanagerError(body?.detail || `HTTP ${response.status}`, {
      status: response.status,
    })
  }
  return response.json()
}

/** Is Alertmanager itself answering? Also yields its version. */
export function fetchAlertmanagerStatus(signal) {
  return api('/api/v2/status', null, signal)
}

/**
 * Flatten one API alert into the shape the panel renders.
 *
 * `state` collapses Alertmanager's status object: 'suppressed' means either
 * silenced by a person or inhibited by a bigger alert, and the two are worth
 * distinguishing because one is a decision and the other is a consequence.
 */
export function normalizeAlert(alert) {
  const status = alert?.status || {}
  const silenced = (status.silencedBy || []).length > 0
  const inhibited = (status.inhibitedBy || []).length > 0

  return {
    ...normalizeAlertBase(alert, {
      state: silenced ? 'silenced' : inhibited ? 'inhibited' : status.state || 'active',
    }),
    // Added by the API (incidents.annotate): who has said they are on it,
    // and the silence holding it back - its end, and for a signed-in reader
    // who made it and why. null when there is neither.
    acknowledged: alert?.acknowledged || null,
    silence: alert?.silence || null,
  }
}

/**
 * True for an alert that exists to prove the alerting pipeline is alive -
 * the always-firing Watchdog rule (severity "none"). It is meant for an
 * external dead-man's switch, never for a person, so it is kept out of the
 * Active alerts panel and the bell: an alert that is always firing would
 * teach everyone to ignore the list.
 */
export function isPipelineHeartbeat(alert) {
  return alert?.labels?.severity === 'none'
}

function matchesAllLabels(alertLabels, heldLabels) {
  return Object.entries(alertLabels || {}).every(([key, value]) => heldLabels?.[key] === value)
}

/**
 * Layer what Alertmanager knows onto Prometheus's own alert list.
 *
 * Two facts come from Alertmanager: an alert has been silenced by a person,
 * or inhibited by a bigger alert - and, through the API, the silence's end
 * and author and who has acknowledged the alert. Its fingerprint is carried
 * as `amFingerprint`, which is what an acknowledgement is keyed on. Its
 * `startsAt` is also preferred
 * when it has one, because that is the moment the alert fired rather than
 * the moment it went pending. Matched by labels - Alertmanager adds the
 * external labels but never drops one - so every label of the rule alert
 * must appear on the held alert. Pending alerts are never held by
 * Alertmanager and pass through untouched, as does everything when it is
 * not answering (`held` null or empty).
 */
export function withAlertmanagerState(ruleAlerts, held) {
  if (!held?.length) return ruleAlerts
  const heldAlerts = held.map(normalizeAlert)
  return ruleAlerts.map((alert) => {
    if (alert.state !== 'active') return alert
    const match = heldAlerts.find((heldAlert) => matchesAllLabels(alert.labels, heldAlert.labels))
    if (!match) return alert
    const muted = match.state === 'silenced' || match.state === 'inhibited'
    return {
      ...alert,
      state: muted ? match.state : alert.state,
      startsAt: match.startsAt ?? alert.startsAt,
      amFingerprint: match.fingerprint,
      acknowledged: match.acknowledged,
      silence: match.silence,
    }
  })
}

/**
 * Drop alerts for servers the inventory no longer counts as active.
 *
 * The inventory changes the instant someone marks a machine inactive,
 * archives or trashes it; Alertmanager learns of it 20-30 seconds later,
 * after Prometheus has re-read the discovery file, re-evaluated the rule and
 * sent the resolve. In that window Alertmanager still holds the alert, and a
 * page faithfully showing Alertmanager would show a warning for a machine
 * the operator just silenced on purpose. So the page applies what it already
 * knows: an alert whose `server_id` names a server that is not active is
 * hidden. Alerts with no server (the stack's own) pass through. Nothing is
 * delivered to mail or chat in those seconds anyway, so this hides nothing
 * that Alertmanager would go on to act on.
 */
export function alertsForFleet(alerts, fleet) {
  if (!fleet?.length) return alerts
  const stateOf = new Map(fleet.map((s) => [s.id, s.state || 'active']))
  return alerts.filter((a) => {
    const id = a.labels?.server_id
    return !id || !stateOf.has(id) || stateOf.get(id) === 'active'
  })
}

/**
 * How bad each alert severity is, higher being worse. The one table for the
 * `severity` label our rules set (prometheus/alert.rules.yml): the Active
 * alerts panel, the bell and this module's ordering all rank by it, so an
 * alert can never be "critical" in one place and middling in another. A
 * severity not listed here ranks below all of them.
 *
 * Not to be confused with Microsoft's MsrcSeverity on pending Windows
 * updates (critical/important/moderate/low), which UpdatesPanel ranks
 * separately - a different vocabulary from a different system.
 */
export const ALERT_SEVERITY_RANK = { critical: 3, warning: 2, info: 1 }

// An acknowledged alert is still firing, but somebody has it: after the ones
// nobody has yet, before the ones that are held back altogether.
const MUTED_RANK = (a) =>
  a.state === 'active' ? (a.acknowledged ? 1.5 : 0) : a.state === 'pending' ? 1 : 2

/** Worst first, then firing before pending before acknowledged before silenced, then longest-firing first. */
export function compareAlerts(a, b) {
  const bySeverity = (ALERT_SEVERITY_RANK[b.severity] || 0) - (ALERT_SEVERITY_RANK[a.severity] || 0)
  if (bySeverity) return bySeverity
  // Firing first, then pending, then acknowledged, then anything silenced or
  // inhibited.
  const muted = MUTED_RANK(a) - MUTED_RANK(b)
  if (muted) return muted
  return (a.startsAt || 0) - (b.startsAt || 0)
}
