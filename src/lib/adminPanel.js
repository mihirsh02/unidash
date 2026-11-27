// ---------------------------------------------------------------------------
// The admin panel's client: the stack's services, its storage, and backups
// ---------------------------------------------------------------------------
// backend/app/api/admin_panel.py. Super Admin only, there and here. Backups
// are requests the scheduler answers within seconds (ops_requests), restarts
// and image clean-ups requests the control service answers (deploy/control.py):
// the panel asks, then watches the request's row until it has an outcome.
// ---------------------------------------------------------------------------

// With their extensions, so the module also loads under plain Node for tests/.
import { formatDateTime } from './format.js'
import { request, setAgentUpdate } from './inventory.js'

export const fetchServices = () => request('/admin/services', { background: true })
export const fetchStorage = () => request('/admin/storage', { background: true })
export const fetchAgents = () => request('/admin/agents', { background: true })
// Each machine takes it at its next announce (within 5 minutes).
export const updateAgents = (ids) => Promise.all(ids.map((id) => setAgentUpdate(id, true)))
export const backupNow = () => request('/admin/backups', { method: 'POST' })
export const deleteBackup = (name) => request(`/admin/backups/${encodeURIComponent(name)}`, { method: 'DELETE' })
export const deleteFailed = () => request('/admin/backups/failed/delete', { method: 'POST' })
export const restartService = (name) =>
  request(`/admin/services/${encodeURIComponent(name)}/restart`, { method: 'POST' })
export const pruneImages = () => request('/admin/images/prune', { method: 'POST' })
export const pruneBuildCache = () => request('/admin/build-cache/prune', { method: 'POST' })
// Cliq notifications (backend/app/cliq_channels.py): the channels' and bots'
// webhooks. Links are never read back whole, so what comes back is the
// masked link the list shows. `kind` is 'channel' or 'bot'.
export const fetchCliqChannels = () => request('/admin/cliq-channels', { background: true })
export const addCliqChannel = (name, url, kind = 'channel') =>
  request('/admin/cliq-channels', { method: 'POST', body: JSON.stringify({ name, url, kind }) })
export const changeCliqChannel = (id, change) =>
  request(`/admin/cliq-channels/${id}`, { method: 'PATCH', body: JSON.stringify(change) })
export const removeCliqChannel = (id) => request(`/admin/cliq-channels/${id}`, { method: 'DELETE' })
export const testCliqChannel = (id) => request(`/admin/cliq-channels/${id}/test`, { method: 'POST' })
export const pushCliqDigest = (id) => request(`/admin/cliq-channels/${id}/digest`, { method: 'POST' })
export const pushCliqMonthly = (id) => request(`/admin/cliq-channels/${id}/monthly`, { method: 'POST' })

/**
 * What restarting a service costs the person pressing the button, said
 * before they confirm it; null where it costs them nothing they would notice.
 */
export const RESTART_WARNING = {
  web: 'The dashboard is unreachable for a few seconds.',
  api: 'The dashboard stops answering for a few seconds.',
  postgres: 'Everything that needs the database pauses for up to a minute.',
  scheduler: 'A backup or drill running now is stopped.',
}

/** A run's name ("2026-09-27T023033Z", or a restore snapshot's) as a time. */
function runTime(name) {
  const m = String(name).match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z$/)
  if (!m) return null
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
}

/** The run list newest first by the time in its name, whatever its kind. */
export function sortRuns(runs) {
  return [...(runs || [])].sort((a, b) => (runTime(b.name) ?? 0) - (runTime(a.name) ?? 0))
}

/** When a run was taken, for its row. */
export function runWhen(name) {
  const at = runTime(name)
  return at == null ? name : formatDateTime(at)
}

/** What a run is, in a word or two. */
export function runLabel(run) {
  if (run.kind === 'snapshot') return 'restore snapshot'
  if (!run.verified) return 'failed'
  return run.newest ? 'newest · kept' : 'verified'
}

/** How long a finished request stays in the panel's list, in ms. */
export const SHOWN_FOR_MS = 30000

/**
 * The requests worth listing at `now`: every one still waiting or running,
 * and the finished ones for SHOWN_FOR_MS after they finished. The audit log
 * keeps the lasting record.
 */
export function recentRequests(requests, now, shownFor = SHOWN_FOR_MS) {
  return (requests || []).filter((r) => !r.finished_at || now - Date.parse(r.finished_at) < shownFor)
}

/**
 * When the next of `requests` should leave the list, as ms from `now`; null
 * when none will. Give it the ones on show, not every one the API sent: the
 * list is drawn against a clock that can be behind `now` (it starts at the
 * refresh clock's last tick), so a row can still be drawn after its 30 seconds
 * are up. That one is due now - 0, never dropped - so the timer fires, the
 * clock catches up, the row goes, and with nothing finished left on show the
 * loop stops.
 */
export function nextExpiry(requests, now, shownFor = SHOWN_FOR_MS) {
  const due = (requests || []).filter((r) => r.finished_at).map((r) => Date.parse(r.finished_at) + shownFor - now)
  return due.length ? Math.max(0, Math.min(...due)) : null
}

/** Is anything the panel asked for still on its way? */
export const pending = (requests) => (requests || []).some((r) => !r.finished_at)

const REQUEST_WHAT = {
  backup: () => 'Back up now',
  delete_failed: () => 'Delete failed runs',
  delete_backup: (r) => `Delete ${runWhen(r.target)}`,
  restart: (r) => `Restart ${r.target}`,
  prune_images: () => 'Delete old images',
  prune_build_cache: () => 'Clear build cache',
}

/** Who answers each kind of request, for "waiting for ...". */
const ANSWERED_BY = { restart: 'control service', prune_images: 'control service', prune_build_cache: 'control service' }

/** A request as a line: "backup - done", "delete 2026-09-26 - refused: ...". */
export function requestText(r) {
  const what = (REQUEST_WHAT[r.kind] || (() => r.kind))(r)
  if (!r.started_at) return `${what} — waiting for the ${ANSWERED_BY[r.kind] || 'scheduler'}`
  if (!r.finished_at) return `${what} — running`
  return `${what} — ${r.ok ? 'done' : 'refused or failed'}${r.result ? `: ${r.result}` : ''}`
}
