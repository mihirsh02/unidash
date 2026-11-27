import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'

import { useRefresh } from '../hooks/prometheus/refresh'
import {
  addCliqChannel,
  backupNow,
  changeCliqChannel,
  deleteBackup,
  deleteFailed,
  fetchAgents,
  fetchCliqChannels,
  fetchServices,
  fetchStorage,
  nextExpiry,
  pending,
  pruneBuildCache,
  pruneImages,
  pushCliqDigest,
  pushCliqMonthly,
  recentRequests,
  removeCliqChannel,
  requestText,
  RESTART_WARNING,
  restartService,
  runLabel,
  runWhen,
  sortRuns,
  testCliqChannel,
  updateAgents,
} from '../lib/adminPanel'
// Bytes as the rest of the dashboard writes them - the Monitoring stack tab
// beside this one included - so one disk is not two sizes on one page.
import { listArchiveMonths, monthArchiveHref, monthName } from '../lib/activity'
import { formatBytes, formatDateTime, formatRelative } from '../lib/format'
import { ADMIN_TABS, formatRoute } from '../lib/route'
import ConfigCount from './ConfigCount'
import { BackIcon } from './Icons'
import StackPanel from './StackPanel'

// Users is also a dialog (a side admin's and a domain moderator's, from their
// menu) and is held here as a tab in the chunk it already has; the audit log
// is only ever this page's, in a chunk of its own.
const UsersDialog = lazy(() => import('./UsersDialog'))
const AuditLog = lazy(() => import('./AuditLog'))

const TAB_LABELS = {
  users: 'Users',
  audit: 'Audit log',
  services: 'Services',
  stack: 'Monitoring stack',
  storage: 'Storage & backups',
  archives: 'Archives',
  agents: 'Agents',
  cliq: 'Cliq notifications',
}

/** How often a request the panel is waiting on is looked at again. */
const WATCH_MS = 3000

/**
 * The Super Admin's panel (#/admin): accounts, the audit log, the stack's
 * services and its health, what it keeps on disk, and the agents that are
 * behind. Reached from the profile menu, and only there, by a Super Admin;
 * the API refuses everyone else whatever this shows.
 *
 * `tab` is the route's as it came (DashboardContent passes it straight
 * through): an unknown one is the first tab. `configProblems` is the Dashboard's list
 * (useConfigProblems), counted on the Monitoring stack tab and listed in it.
 */
export default function AdminPage({ tab, onTab, onBack, domains, currentUser, fleetSize = null, configProblems = null }) {
  const current = ADMIN_TABS.includes(tab) ? tab : ADMIN_TABS[0]
  return (
    <div className="admin-page">
      <nav className="admin-nav" aria-label="Admin panel">
        <h1 className="admin-title">Admin panel</h1>
        {ADMIN_TABS.map((id) => (
          <button
            key={id}
            type="button"
            className="admin-nav-item"
            aria-current={id === current ? 'page' : undefined}
            onClick={() => onTab(id)}
          >
            {TAB_LABELS[id]}
            {id === 'stack' && <ConfigCount problems={configProblems} />}
          </button>
        ))}
        <button type="button" className="admin-nav-item admin-nav-back" onClick={onBack}>
          <BackIcon />
          Back to the fleet
        </button>
      </nav>
      <div className="admin-body">
        <Suspense fallback={<div className="view-loading" aria-busy="true" />}>
          {current === 'users' && <UsersDialog embedded domains={domains} currentUser={currentUser} />}
          {current === 'audit' && <AuditLog />}
          {current === 'services' && <ServicesTab />}
          {current === 'stack' && <StackPanel fleetSize={fleetSize} problems={configProblems} />}
          {current === 'storage' && <StorageTab />}
          {current === 'archives' && <ArchivesTab />}
          {current === 'agents' && <AgentsTab />}
          {current === 'cliq' && <CliqTab />}
        </Suspense>
      </div>
    </div>
  )
}

/** Ask on the refresh clock, and sooner while `hurry` says something is on its way. */
function usePolled(load, hurry = () => false) {
  const { tick } = useRefresh()
  const [state, setState] = useState({ data: null, error: null })
  const [bump, setBump] = useState(0)
  const reload = useCallback(() => setBump((n) => n + 1), [])
  useEffect(() => {
    let cancelled = false
    load()
      .then((data) => !cancelled && setState({ data, error: null }))
      .catch((err) => !cancelled && setState((s) => ({ data: s.data, error: err.message })))
    return () => {
      cancelled = true
    }
  }, [load, tick, bump])
  const busy = hurry(state.data)
  useEffect(() => {
    if (!busy) return undefined
    const id = setTimeout(reload, WATCH_MS)
    return () => clearTimeout(id)
  }, [busy, state.data, reload])
  return { ...state, reload }
}

const STATE_TEXT = { up: 'Up', down: 'Down', unknown: 'Unknown' }

/**
 * A request's outcome under the list it belongs to: the newest five, each
 * finished one for 30 seconds after it finished (SHOWN_FOR_MS). The clock
 * starts at the page's own and is moved on by a timer set for the next one
 * due to go, so a line leaves on time between refreshes. The timer is worked
 * out from the lines on show against the real time: the page's clock can be
 * minutes old, so a line can be drawn after its 30 seconds - that one is due
 * at once, rather than left with no timer (and, with Refresh off, forever).
 */
function Requests({ requests, label }) {
  const { at } = useRefresh()
  const [now, setNow] = useState(at)
  const clock = Math.max(now, at)
  useEffect(() => {
    const wait = nextExpiry(recentRequests(requests, clock), Date.now())
    if (wait == null) return undefined
    const id = setTimeout(() => setNow(Date.now()), wait + 50)
    return () => clearTimeout(id)
  }, [requests, clock])
  const shown = recentRequests(requests, clock)
  if (!shown.length) return null
  return (
    <ul className="admin-requests" aria-label={label}>
      {shown.slice(0, 5).map((r) => (
        <li key={r.id} className={`admin-request${r.finished_at ? (r.ok ? ' is-ok' : ' is-bad') : ' is-waiting'}`}>
          {requestText(r)}
          <span className="admin-request-by">{r.by ? ` · ${r.by}` : ''}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Where the focus goes around a tab's two-step confirms. Each one swaps the
 * button pressed for an `.admin-confirm` group, and each answer swaps it
 * back, so the focused control is gone both times and a keyboard user would
 * land on <body>. Into the group's Keep when it opens (the safe answer; the
 * danger button is one Shift+Tab away), and back to the button that asked
 * when it closes - UsersDialog's EditSide does the same. `trigger(key)` is
 * the ref for the button that opens confirm `key`; `keepRef` goes on Keep,
 * and only one confirm is open at a time, so one ref does for all of them.
 */
function useConfirmFocus(confirm) {
  const keepRef = useRef(null)
  const triggers = useRef(new Map())
  const was = useRef(null)
  useEffect(() => {
    if (confirm != null) keepRef.current?.focus()
    else if (was.current != null) triggers.current.get(was.current)?.focus()
    was.current = confirm
  }, [confirm])
  const trigger = (key) => (el) => {
    if (el) triggers.current.set(key, el)
    else triggers.current.delete(key)
  }
  return { keepRef, trigger }
}

/** Run an action, then look again; its error, if any, for the tab to show. */
function useAct(reload, setConfirm) {
  const [actionError, setActionError] = useState(null)
  const act = async (fn) => {
    setActionError(null)
    setConfirm(null)
    try {
      await fn()
    } catch (err) {
      setActionError(err.message)
    }
    reload()
  }
  return { act, actionError }
}

function ServicesTab() {
  const { data, error, reload } = usePolled(fetchServices, (d) => pending(d?.requests))
  const [confirm, setConfirm] = useState(null)
  const { act, actionError } = useAct(reload, setConfirm)
  const { keepRef, trigger } = useConfirmFocus(confirm)
  const waitingFor = new Set((data?.requests || []).filter((r) => !r.finished_at).map((r) => r.target))
  return (
    <section className="admin-section" aria-labelledby="admin-services">
      <h2 id="admin-services" className="admin-heading">
        Services
      </h2>
      <p className="admin-hint">
        The stack&apos;s long-running containers, as each one reports itself. A restart is done by the control
        service and takes up to a minute; every one is in the audit log.
        {data && !data.can_restart && ' The control service is not running, so restarting is not possible now.'}
      </p>
      {error && <div className="panel-error">{error}</div>}
      {actionError && (
        <div className="panel-error" role="alert">
          {actionError}
        </div>
      )}
      <Requests requests={data?.requests} label="Restarts asked for" />
      {!data ? (
        <div className="panel-empty">Loading…</div>
      ) : (
        <ul className="admin-list">
          {data.services.map((s) => (
            <li key={s.name} className={`admin-row admin-row--action admin-row--${s.state}`}>
              <span className="admin-dot" aria-hidden="true" />
              <span className="admin-row-main">
                <span className="admin-row-name">{s.name}</span>
                <span className="admin-row-about">
                  {confirm === s.name && RESTART_WARNING[s.name] ? RESTART_WARNING[s.name] : s.about}
                </span>
              </span>
              <span className="admin-row-detail">{s.detail}</span>
              <span className={`admin-state admin-state--${s.state}`}>{STATE_TEXT[s.state] || s.state}</span>
              <span className="admin-row-action">
                {!s.restartable ? null : confirm === s.name ? (
                  <span className="admin-confirm" role="group" aria-label={`Restart ${s.name}`}>
                    <button
                      type="button"
                      className="ghost-btn danger-btn"
                      onClick={() => act(() => restartService(s.name))}
                    >
                      Restart
                    </button>
                    <button type="button" className="ghost-btn" ref={keepRef} onClick={() => setConfirm(null)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="ghost-btn"
                    ref={trigger(s.name)}
                    disabled={!data.can_restart || waitingFor.has(s.name)}
                    aria-label={`Restart ${s.name}`}
                    onClick={() => setConfirm(s.name)}
                  >
                    {waitingFor.has(s.name) ? 'Restarting…' : 'Restart'}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function StorageTab() {
  const { data, error, reload } = usePolled(fetchStorage, (d) => pending(d?.requests))
  const [confirm, setConfirm] = useState(null)
  const { act, actionError } = useAct(reload, setConfirm)
  const { keepRef, trigger } = useConfirmFocus(confirm)

  const runs = sortRuns(data?.backups?.runs)
  const failed = runs.filter((r) => r.kind === 'run' && !r.verified).length
  const waiting = pending(data?.requests)
  const docker = data?.docker
  const images = docker?.images
  const cache = docker?.build_cache

  return (
    <section className="admin-section" aria-labelledby="admin-storage">
      <h2 id="admin-storage" className="admin-heading">
        Storage &amp; backups
      </h2>
      {error && <div className="panel-error">{error}</div>}
      <div className="admin-cards">
        <div className="admin-card">
          <span className="admin-card-label">Database</span>
          <span className="admin-card-value">{formatBytes(data?.database_bytes)}</span>
          <span className="admin-card-note">every piece of UniDash&apos;s own data</span>
        </div>
        <div className="admin-card">
          <span className="admin-card-label">Metrics history</span>
          <span className="admin-card-value">{formatBytes(data?.metrics_bytes)}</span>
          <span className="admin-card-note">30 days, then purged</span>
        </div>
        <div className="admin-card">
          <span className="admin-card-label">Backups</span>
          <span className="admin-card-value">{formatBytes(data?.backups?.bytes)}</span>
          <span className="admin-card-note">
            {runs.length} {runs.length === 1 ? 'run' : 'runs'}, three months at most
          </span>
        </div>
        <div className="admin-card">
          <span className="admin-card-label">Images</span>
          <span className="admin-card-value">{formatBytes(images?.bytes)}</span>
          <span className="admin-card-note">
            {images ? `${formatBytes(images.reclaimable_bytes)} in old releases` : 'not measured yet'}
          </span>
        </div>
        <div className="admin-card">
          <span className="admin-card-label">Build cache</span>
          <span className="admin-card-value">{formatBytes(cache?.bytes)}</span>
          <span className="admin-card-note">
            {cache ? `${formatBytes(cache.unused_bytes)} not in use` : 'not measured yet'}
          </span>
        </div>
      </div>

      <div className="admin-actions">
        <button type="button" className="primary-btn" disabled={!data || waiting} onClick={() => act(backupNow)}>
          Back up now
        </button>
        {confirm === 'failed' ? (
          <span className="admin-confirm" role="group" aria-label="Delete the failed runs">
            Delete {failed} failed {failed === 1 ? 'run' : 'runs'}?
            <button type="button" className="ghost-btn danger-btn" onClick={() => act(deleteFailed)}>
              Delete
            </button>
            <button type="button" className="ghost-btn" ref={keepRef} onClick={() => setConfirm(null)}>
              Keep
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="ghost-btn"
            ref={trigger('failed')}
            disabled={!failed || waiting}
            onClick={() => setConfirm('failed')}
          >
            Delete failed runs{failed ? ` (${failed})` : ''}
          </button>
        )}
        {confirm === 'images' ? (
          <span className="admin-confirm" role="group" aria-label="Delete old images">
            Delete {images?.delete} old image {images?.delete === 1 ? 'tag' : 'tags'}? The newest{' '}
            {docker?.keep_releases ?? 3} releases stay, for a rollback.
            <button type="button" className="ghost-btn danger-btn" onClick={() => act(pruneImages)}>
              Delete
            </button>
            <button type="button" className="ghost-btn" ref={keepRef} onClick={() => setConfirm(null)}>
              Keep
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="ghost-btn"
            ref={trigger('images')}
            disabled={!docker?.running || !images?.delete || waiting}
            onClick={() => setConfirm('images')}
          >
            Delete old images{images?.delete ? ` (${formatBytes(images.reclaimable_bytes)})` : ''}
          </button>
        )}
        {confirm === 'cache' ? (
          <span className="admin-confirm" role="group" aria-label="Clear build cache">
            Clear all build cache not in use? The next release builds more slowly, once.
            <button type="button" className="ghost-btn danger-btn" onClick={() => act(pruneBuildCache)}>
              Clear
            </button>
            <button type="button" className="ghost-btn" ref={keepRef} onClick={() => setConfirm(null)}>
              Keep
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="ghost-btn"
            ref={trigger('cache')}
            disabled={!docker?.running || !cache?.unused_bytes || waiting}
            onClick={() => setConfirm('cache')}
          >
            Clear build cache
          </button>
        )}
      </div>
      {data && !docker?.running && (
        <p className="admin-hint">The control service is not running, so images and the build cache cannot be cleaned now.</p>
      )}
      {actionError && (
        <div className="panel-error" role="alert">
          {actionError}
        </div>
      )}

      <Requests requests={data?.requests} label="What was asked of the scheduler and the control service" />

      {!data ? (
        <div className="panel-empty">Loading…</div>
      ) : runs.length === 0 ? (
        <div className="panel-empty">
          No backups are listed yet. The scheduler publishes the list every minute; on a stack without it there
          is nothing to show.
        </div>
      ) : (
        <ul className="admin-list">
          {runs.map((run) => (
            <li key={run.name} className={`admin-row admin-row--${run.kind === 'run' && !run.verified ? 'down' : 'up'}`}>
              <span className="admin-dot" aria-hidden="true" />
              <span className="admin-row-main">
                <span className="admin-row-name">{runWhen(run.name)}</span>
                <span className="admin-row-about">
                  {runLabel(run)}
                  {run.history ? ' · with metrics history' : ''}
                </span>
              </span>
              <span className="admin-row-detail">{formatBytes(run.bytes)}</span>
              {run.newest ? (
                <span className="admin-state admin-state--up" title="What a restore needs; never deleted">
                  Kept
                </span>
              ) : confirm === run.name ? (
                <span className="admin-confirm" role="group" aria-label={`Delete the backup of ${runWhen(run.name)}`}>
                  <button type="button" className="ghost-btn danger-btn" onClick={() => act(() => deleteBackup(run.name))}>
                    Delete
                  </button>
                  <button type="button" className="ghost-btn" ref={keepRef} onClick={() => setConfirm(null)}>
                    Keep
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="ghost-btn"
                  ref={trigger(run.name)}
                  disabled={waiting}
                  aria-label={`Delete the backup of ${runWhen(run.name)}`}
                  onClick={() => setConfirm(run.name)}
                >
                  Delete
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

    </section>
  )
}

/**
 * Server activity past its 30 days (backend/app/activity.py), by month: each
 * download is one .tar of that month's daily gzip JSON-lines files, every
 * server's. Plain links, so the browser saves the file with the session
 * cookie; each download is audited.
 */
function ArchivesTab() {
  const { data, error } = usePolled(listArchiveMonths)
  return (
    <section className="admin-section" aria-labelledby="admin-archives">
      <h2 id="admin-archives" className="admin-heading">
        Activity archives
      </h2>
      <p className="admin-hint">
        Sign-ins and commands older than 30 days, one download per month holding every server&apos;s days.
      </p>
      {error && <div className="panel-error">{error}</div>}
      {!data ? (
        !error && <div className="panel-empty">Loading…</div>
      ) : data.length === 0 ? (
        <div className="panel-empty">No activity is old enough to be archived yet.</div>
      ) : (
        <ul className="admin-list">
          {data.map((m) => (
            <li key={m.month} className="admin-row admin-row--up">
              <span className="admin-dot" aria-hidden="true" />
              <span className="admin-row-main">
                <span className="admin-row-name">{monthName(m.month)}</span>
                <span className="admin-row-about">
                  {m.servers} {m.servers === 1 ? 'server' : 'servers'} · {m.files} {m.files === 1 ? 'file' : 'files'}
                </span>
              </span>
              <span className="admin-row-detail">{formatBytes(m.bytes)}</span>
              {/* A button like the backups' Delete beside it, not a link: the
                  site's button look is for <button>. It follows a plain link,
                  so the browser saves the file with the session cookie. */}
              <button
                type="button"
                className="ghost-btn"
                aria-label={`Download ${monthName(m.month)}`}
                onClick={() => {
                  const a = document.createElement('a')
                  a.href = monthArchiveHref(m.month)
                  a.download = `activity-${m.month}.tar`
                  document.body.appendChild(a)
                  a.click()
                  a.remove()
                }}
              >
                Download
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const OS_NAME = { windows: 'Windows', linux: 'Linux' }

// The Agents tab's statuses (backend/app/api/admin_panel.py _agent_status):
// the chip's word and look, and the phrase under the version.
const AGENT_STATUS = {
  ok: { text: 'Up to date', tone: 'up' },
  behind: { text: 'Behind', tone: 'warn' },
  waiting: { text: 'Waiting', tone: 'warn' },
  unenrolled: { text: 'Not checking in', tone: 'warn' },
  downloading: { text: 'Downloading', tone: 'info' },
  installing: { text: 'Installing', tone: 'info' },
  verifying: { text: 'Verifying', tone: 'info' },
  failed: { text: 'Failed', tone: 'down' },
  silent: { text: 'Silent', tone: null },
}
const IN_FLIGHT = new Set(['downloading', 'installing', 'verifying'])

/** "within 45 s" / "within 3 min": the spread an offer gives its agent. */
const within = (seconds) => (seconds < 120 ? `within ${seconds} s` : `within ${Math.round(seconds / 60)} min`)

/** What a machine's row says beside its version, from its status and the agent's last word. */
function agentDetail(m, now, spread) {
  const ago = (iso) => (iso ? formatRelative((now - new Date(iso).getTime()) / 1000) : null)
  const u = m.update
  switch (m.status) {
    case 'downloading':
      return `downloading, started ${ago(u?.at) || 'just now'}`
    case 'installing':
      return `installing, started ${ago(u?.at) || 'just now'}`
    case 'verifying':
      return 'new version up, confirming within 30 s'
    case 'failed':
      return `${u?.version || m.latest} ${u?.detail || 'failed'}${u?.at ? `, ${ago(u.at)}` : ''}`
    case 'waiting':
      // Collected at a check-in: the agent is in its random spread, which an
      // agent from before 2026.11.02.6 keeps at ten minutes whatever it is told.
      return m.offered
        ? `offer collected ${ago(m.offered)}, starting ${within(m.version >= '2026.11.02.6' ? spread || 600 : 600)}`
        : 'update requested, waiting for its next check-in'
    case 'unenrolled':
      // Its version is read off its metrics page; it has never called UniDash,
      // so no update request reaches it. The current package enrols it.
      return 'never checked in; install the current package on it once to enrol it'
    case 'silent':
      return m.requested ? 'update requested, agent not answering' : 'agent not answering'
    case 'ok':
      return u?.status === 'ok' && u.version === m.version && u.at ? `updated ${ago(u.at)}` : ''
    default:
      return ''
  }
}

/**
 * Every machine with an agent and where its update stands (GET /admin/agents,
 * polled on the page's clock): the version it runs against the one on offer
 * (the agent/dist this deploy carries, signed by agent/build.sh), and what
 * the agent itself last said about updating - downloading, installing,
 * verifying, done, or failed and rolled back. A machine asked to update
 * fetches the signed installer at its next check-in and reports each step.
 */
function AgentsTab() {
  const { data, error, reload } = usePolled(fetchAgents, (d) => (d?.all || []).some((m) => IN_FLIGHT.has(m.status)))
  const [, setConfirm] = useState(null)
  const { act, actionError } = useAct(reload, setConfirm)
  const { at: now } = useRefresh()
  const all = data?.all || []
  const latest = data?.latest || {}
  const behind = all.filter((m) => m.status === 'behind').map((m) => m.id)
  const failed = all.filter((m) => m.status === 'failed').map((m) => m.id)
  const inFlight = all.filter((m) => IN_FLIGHT.has(m.status)).length
  const waiting = all.filter((m) => m.status === 'waiting').length
  const upToDate = all.filter((m) => m.status === 'ok').length

  return (
    <section className="admin-section" aria-labelledby="admin-agents">
      <h2 id="admin-agents" className="admin-heading">
        Agents
      </h2>
      <p className="admin-hint">
        Every machine with an agent, and where its update stands against the version on offer - the one in the
        repository at this deploy (agent/VERSION). Update: each machine fetches the signed installer at its next
        check-in, within 5 minutes, runs it silently, keeps its settings, and reports each step here; a version that
        does not stay up is rolled back by the agent itself.
      </p>
      <div className="admin-actions">
        {behind.length > 0 && (
          <button type="button" className="ghost-btn" onClick={() => act(() => updateAgents(behind))}>
            Update {behind.length} {behind.length === 1 ? 'machine' : 'machines'}
          </button>
        )}
        {failed.length > 0 && (
          <button type="button" className="ghost-btn" onClick={() => act(() => updateAgents(failed))}>
            Retry {failed.length} failed
          </button>
        )}
      </div>
      {actionError && <div className="panel-error">{actionError}</div>}
      {error && <div className="panel-error">{error}</div>}
      {!data ? (
        <div className="panel-empty">Loading…</div>
      ) : (
        <>
          <div className="admin-cards">
            {['windows', 'linux'].map((os) => (
              <div key={os} className="admin-card">
                <span className="admin-card-label">{OS_NAME[os]} latest</span>
                <span className="admin-card-value admin-card-value--version">{latest[os]?.agent || '—'}</span>
                <span className="admin-card-note">agent</span>
              </div>
            ))}
            <div className="admin-card">
              <span className="admin-card-label">Up to date</span>
              <span className="admin-card-value">
                {upToDate} of {data.machines}
              </span>
              <span className="admin-card-note">machines with an agent answering</span>
            </div>
            <div className="admin-card">
              <span className="admin-card-label">Updating now</span>
              <span className="admin-card-value">{inFlight}</span>
              <span className="admin-card-note">
                {[failed.length > 0 && `${failed.length} failed`, waiting > 0 && `${waiting} waiting`]
                  .filter(Boolean)
                  .join(' · ') || 'downloading, installing or verifying'}
              </span>
            </div>
          </div>
          {all.length === 0 ? (
            <div className="panel-empty">No machine has an agent answering yet.</div>
          ) : (
            <ul className="admin-list" aria-label="Machines with an agent">
              {all.map((m) => {
                const st = AGENT_STATUS[m.status] || AGENT_STATUS.silent
                const detail = agentDetail(m, now, data.spread)
                return (
                  <li key={m.id} className={`admin-row${st.tone ? ` admin-row--${st.tone}` : ''}`}>
                    <span className="admin-dot" aria-hidden="true" />
                    <span className="admin-row-main">
                      <a className="admin-row-name admin-row-link" href={formatRoute({ view: 'server', id: m.id })}>
                        {m.name}
                      </a>
                      <span className="admin-row-about">
                        {[
                          OS_NAME[m.os],
                          m.domain,
                          m.state !== 'active' && m.state,
                          m.agent_seen && `checked in ${formatRelative((now - new Date(m.agent_seen).getTime()) / 1000)}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    <span className="admin-row-detail admin-behind">
                      <span>
                        agent {m.version || 'no version reported'}
                        {m.latest && m.version !== m.latest ? ` → ${m.latest}` : ''}
                        {detail ? ` · ${detail}` : ''}
                      </span>
                    </span>
                    <span className={`admin-state${st.tone ? ` admin-state--${st.tone}` : ''}`}>{st.text}</span>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

/**
 * Cliq notifications: where UniDash posts in Zoho Cliq. Two kinds of target
 * (backend/app/cliq_channels.py), each a section here: a channel's incoming
 * webhook, and a bot's, whose messages reach the bot's subscribers. Every
 * alert and note goes to every target; the weekly digest and the monthly
 * report go to the default target when one is set, else to all of them -
 * and any row can be sent either report now. A link is a credential, so the
 * list shows it masked; Test posts one line to that target alone, which is
 * how the person adding it sees it is the right one.
 */
function CliqTab() {
  const { data, error, reload } = usePolled(fetchCliqChannels)
  const [confirm, setConfirm] = useState(null)
  const { act, actionError } = useAct(reload, setConfirm)
  const { keepRef, trigger } = useConfirmFocus(confirm)
  const [note, setNote] = useState(null)
  const channels = data?.channels || []
  const hasDefault = channels.some((c) => c.default)
  const say = (text) => setNote(text)
  const run = (fn) => {
    setNote(null)
    return act(fn)
  }
  return (
    <section className="admin-section" aria-labelledby="admin-cliq">
      <h2 id="admin-cliq" className="admin-heading">
        Cliq notifications
      </h2>
      <p className="admin-hint">
        Alerts and acknowledgements go to each webhook and bot below
        {data?.setting ? ', and to the channel in the settings' : ''} - each takes only what it is set to receive.
        The weekly digest and the monthly report go to the default one
        {hasDefault ? '' : ' - none is set, so they go to all of them'}; any row can be sent either now. A link is a
        credential and is shown masked once saved.
      </p>
      {error && <div className="panel-error">{error}</div>}
      {actionError && <div className="panel-error">{actionError}</div>}
      {note && (
        <p className="admin-hint" role="status">
          {note}
        </p>
      )}
      {!data ? (
        <div className="panel-empty">Loading…</div>
      ) : (
        <>
          <CliqTargets
            kind="channel"
            title="Webhooks"
            hint="A channel's incoming webhook: in Cliq, open the channel, add an incoming webhook under its integrations, and paste its link. Messages appear in that channel, from UniDash."
            placeholder="https://cliq.zoho.com/company/…/api/v2/channelsbyname/ops/message?zapikey=…"
            empty={data.setting ? 'Only the channel in the settings so far.' : 'No channel yet.'}
            rows={channels.filter((c) => c.kind === 'channel')}
            {...{ confirm, setConfirm, keepRef, trigger, run, say }}
          />
          <CliqTargets
            kind="bot"
            title="Bot"
            hint="A bot's incoming webhook: in Cliq, open the bot, add an incoming webhook, and paste its link. Messages go to everyone subscribed to the bot, as a direct message."
            placeholder="https://cliq.zoho.com/company/…/api/v2/bots/unidash/incoming?zapikey=…"
            empty="No bot yet."
            rows={channels.filter((c) => c.kind === 'bot')}
            {...{ confirm, setConfirm, keepRef, trigger, run, say }}
          />
        </>
      )}
    </section>
  )
}

/** What a target can choose to receive (cliq_channels.TOPICS), in its order. */
const CLIQ_TOPICS = [
  ['critical', 'Critical'],
  ['warning', 'Warning'],
  ['info', 'Info'],
  ['resolved', 'Resolved'],
  ['notes', 'Acks & silences'],
]
const ALL_CLIQ_TOPICS = CLIQ_TOPICS.map(([topic]) => topic)

/** One section of the Cliq tab: its rows, each with its actions, and the form that adds one. */
function CliqTargets({ kind, title, hint, placeholder, empty, rows, confirm, setConfirm, keepRef, trigger, run, say }) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [renaming, setRenaming] = useState(null)
  const [draft, setDraft] = useState('')
  const noun = kind === 'bot' ? 'bot' : 'channel'

  const add = (event) => {
    event.preventDefault()
    run(async () => {
      const made = await addCliqChannel(name.trim(), url.trim(), kind)
      setName('')
      setUrl('')
      say(`${made.name} added. Send a test to see it arrive.`)
    })
  }
  const rename = (c) => {
    const next = draft.trim()
    setRenaming(null)
    if (!next || next === c.name) return
    run(async () => {
      await changeCliqChannel(c.id, { name: next })
      say(`${c.name} is now ${next}.`)
    })
  }
  const push = (c, what) => {
    const send = what === 'digest' ? pushCliqDigest : pushCliqMonthly
    const label = what === 'digest' ? 'The weekly digest' : "Last month's report"
    run(async () => {
      const sent = await send(c.id)
      say(sent.delivered ? `${label} went to ${c.name}.` : `Dry run is on: ${label.toLowerCase()} for ${c.name} was logged, not sent.`)
    })
  }
  // A row from before topics existed has none listed, and receives everything.
  const topicsOf = (c) => c.topics || ALL_CLIQ_TOPICS
  const toggle = (c, topic, label) => {
    const had = topicsOf(c).includes(topic)
    const next = ALL_CLIQ_TOPICS.filter((t) => (t === topic ? !had : topicsOf(c).includes(t)))
    run(async () => {
      await changeCliqChannel(c.id, { topics: next })
      say(`${c.name} ${had ? 'no longer receives' : 'now receives'} ${label.toLowerCase()}.`)
    })
  }

  return (
    <div className="admin-subsection admin-subsection--card">
      <div className="cliq-section-head">
        <h3 className="admin-heading admin-heading--sub">
          {title}
          <span className="cliq-count">{rows.length}</span>
        </h3>
        <p className="admin-hint">{hint}</p>
      </div>
      {rows.length === 0 ? (
        <div className="panel-empty">{empty}</div>
      ) : (
        <ul className="admin-list" aria-label={title}>
          {rows.map((c) => (
            <li key={c.id} className={`admin-row admin-row--cliq${c.default ? ' admin-row--up' : ''}`}>
              <span className="admin-dot" aria-hidden="true" />
              <span className="admin-row-main">
                {renaming === c.id ? (
                  <input
                    className="admin-rename"
                    name={`cliq-rename-${c.id}`}
                    value={draft}
                    maxLength={60}
                    aria-label={`New name for ${c.name}`}
                    autoFocus
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') rename(c)
                      if (e.key === 'Escape') setRenaming(null)
                    }}
                    onBlur={() => rename(c)}
                  />
                ) : (
                  <span className="admin-row-name">
                    {c.name}
                    {c.default && <span className="admin-state admin-state--up admin-default-badge">Default</span>}
                  </span>
                )}
                <span
                  className={`admin-row-about${confirm === c.id ? '' : ' admin-row-about--link'}`}
                  title={`${c.link}${c.added_by ? ` · added by ${c.added_by}` : ''}${c.added_at ? ` · ${formatDateTime(c.added_at)}` : ''}`}
                >
                  {confirm === c.id ? `Alerts stop going to this ${noun} the moment it is deleted.` : c.link}
                </span>
              </span>
              <span className="admin-row-action">
                {confirm === c.id ? (
                  <span className="admin-confirm" role="group" aria-label={`Delete ${c.name}`}>
                    <button type="button" className="ghost-btn danger-btn" onClick={() => run(() => removeCliqChannel(c.id))}>
                      Delete
                    </button>
                    <button type="button" className="ghost-btn" ref={keepRef} onClick={() => setConfirm(null)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <>
                    {!c.default && (
                      <button
                        type="button"
                        className="ghost-btn"
                        aria-label={`Make ${c.name} the default`}
                        onClick={() => run(async () => {
                          await changeCliqChannel(c.id, { default: true })
                          say(`${c.name} is the default: the weekly digest and the monthly report go there.`)
                        })}
                      >
                        Make default
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost-btn"
                      aria-label={`Rename ${c.name}`}
                      onClick={() => {
                        setDraft(c.name)
                        setRenaming(c.id)
                      }}
                    >
                      Rename
                    </button>
                    <button type="button" className="ghost-btn" ref={trigger(c.id)} aria-label={`Delete ${c.name}`} onClick={() => setConfirm(c.id)}>
                      Delete
                    </button>
                  </>
                )}
              </span>
              {confirm !== c.id && (
                <div className="cliq-row-foot">
                  <span className="cliq-group" role="group" aria-label={`What ${c.name} receives`}>
                    <span className="cliq-group-label">Receives</span>
                    {CLIQ_TOPICS.map(([topic, label]) => (
                      <button
                        key={topic}
                        type="button"
                        className={`cliq-topic cliq-topic--${topic}`}
                        aria-pressed={topicsOf(c).includes(topic)}
                        aria-label={`${label} to ${c.name}`}
                        onClick={() => toggle(c, topic, label)}
                      >
                        {label}
                      </button>
                    ))}
                  </span>
                  <span className="cliq-group" role="group" aria-label={`Send to ${c.name} now`}>
                    <span className="cliq-group-label">Send now</span>
                    <button type="button" className="ghost-btn" aria-label={`Send a test to ${c.name}`} onClick={() => run(async () => {
                      const sent = await testCliqChannel(c.id)
                      say(sent.delivered ? `A test line went to ${c.name}.` : `Dry run is on: the test to ${c.name} was logged, not sent.`)
                    })}>
                      Test
                    </button>
                    <button type="button" className="ghost-btn" aria-label={`Send the weekly digest to ${c.name}`} onClick={() => push(c, 'digest')}>
                      Weekly digest
                    </button>
                    <button type="button" className="ghost-btn" aria-label={`Send the monthly report to ${c.name}`} onClick={() => push(c, 'monthly')}>
                      Monthly report
                    </button>
                  </span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="admin-actions admin-add-channel" onSubmit={add} aria-label={`Add a ${noun}`}>
        <span className="cliq-group-label cliq-add-label">Add a {noun}</span>
        <label className="field">
          <span className="field-label">{kind === 'bot' ? 'Bot' : 'Channel'}</span>
          <input
            name={`cliq-${kind}-name`}
            value={name}
            maxLength={60}
            placeholder={kind === 'bot' ? 'UniDash bot' : 'Ops'}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field admin-add-channel-link">
          <span className="field-label">Webhook link</span>
          <input
            name={`cliq-${kind}-url`}
            type="url"
            value={url}
            placeholder={placeholder}
            required
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <button type="submit" className="primary-btn" disabled={!name.trim() || !url.trim()}>
          Add {noun}
        </button>
      </form>
    </div>
  )
}
