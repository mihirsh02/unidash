import { useEffect, useMemo, useState } from 'react'
import { useRefresh } from '../hooks/usePrometheus'
import { activityKindLabel, activitySeverity, groupSessions, listActivity } from '../lib/activity'
import { formatDateTime } from '../lib/format'
import { ActivityIcon } from './Icons'
import InfoTip from './InfoTip'

/** The header's figures: what the last 24 hours held, in the panel's words. */
const COUNTS = [
  ['login', 'sign-ins'],
  ['failed_login', 'failed'],
  ['command', 'commands'],
  ['elevation', 'elevations'],
]

/** Which sessions to list. */
const FILTERS = [
  { id: 'all', label: 'All', keep: () => true },
  { id: 'commands', label: 'With commands', keep: (s) => s.commands > 0 },
  { id: 'elevation', label: 'With elevation', keep: (s) => s.elevations > 0 },
  { id: 'open', label: 'Still signed in', keep: (s) => !s.end },
  // Not sessions at all: the sign-ins that failed, by who and from where.
  { id: 'failed', label: 'Failed sign-ins', keep: () => false },
]

const ROW_KIND = { login: 'in', session_reconnect: 'in', logout: 'out', session_disconnect: 'out', elevation: 'el' }

/**
 * Who signed in to this machine, from where, and what they did - what the
 * host agent read from its own log (backend/app/activity.py), as sessions:
 * one row each, newest first, opening to the sign-in, every command and
 * elevation in order, and the sign-out. Failed sign-ins sit apart, grouped.
 * About seven rows show; the rest scroll. Admins and this server's moderators
 * only: ServerDetail draws it for nobody else, and the API refuses anyone
 * else, because a command line can hold a password.
 *
 * Re-asked on every tick of the page's clock: the agent posts every 20
 * seconds, so a sign-in is on the page within half a minute of happening.
 */
export default function ActivityPanel({ server }) {
  const [filter, setFilter] = useState('all')
  const [answer, setAnswer] = useState(null)
  const [error, setError] = useState(null)
  const { at } = useRefresh()

  useEffect(() => {
    const ac = new AbortController()
    listActivity(server.id, 'all', ac.signal)
      .then((body) => {
        if (ac.signal.aborted) return
        setAnswer(body)
        setError(null)
      })
      .catch((err) => {
        if (ac.signal.aborted || err.name === 'AbortError') return
        setError(err.status === 403 ? 'forbidden' : err.message)
      })
    return () => ac.abort()
  }, [server.id, at])

  const { sessions, failed } = useMemo(() => groupSessions(answer?.events || []), [answer])
  // Not this account's server to see: say nothing rather than show a refusal.
  if (error === 'forbidden') return null

  const shown = sessions.filter(FILTERS.find((f) => f.id === filter).keep)
  // How many each filter holds, on its button.
  const countOf = (id) =>
    id === 'failed'
      ? failed.length
      : id === 'all'
        ? null
        : sessions.filter(FILTERS.find((f) => f.id === id).keep).length
  const counts = answer?.counts_24h
  const days = answer?.retention_days ?? 30
  const titleId = `activity-${server.id}`

  return (
    <section className="panel events-panel activity-panel" aria-labelledby={titleId}>
      <div className="panel-head">
        <div className="panel-title">
          <ActivityIcon />
          <span id={titleId}>Activity</span>
          <InfoTip label="About activity">
            Sign-ins, what was done in each session, and sign-outs, as the agent read them from this machine&apos;s own
            log, and in the Export data workbook. Kept here for {days} days, then in the monthly archives on the admin
            panel. Admins and this server&apos;s moderators only: a command line can hold a password.
          </InfoTip>
        </div>
        {counts && (
          <span className="activity-counts" title="The last 24 hours">
            {COUNTS.map(([kind, word]) => `${counts[kind] ?? 0} ${word}`).join(' · ')} in 24h
          </span>
        )}
      </div>

      <div className="history-range" role="group" aria-label="Which sessions">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`history-range-btn${f.id === filter ? ' active' : ''}`}
            aria-pressed={f.id === filter}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
            {countOf(f.id) ? ` (${countOf(f.id)})` : ''}
          </button>
        ))}
      </div>

      {error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : !answer ? (
        <div className="panel-empty">Reading this machine&apos;s activity…</div>
      ) : filter === 'failed' ? (
        failed.length === 0 ? (
          <div className="panel-empty activity-empty">No failed sign-ins.</div>
        ) : (
          // A row per user and address, the attempts' times inside it.
          <div className="activity-sessions">
            {failed.map((f) => (
              <details key={`${f.user}|${f.source}`} className="activity-session-row">
                <summary>
                  <span className="activity-who">
                    <strong>{f.user || 'unknown'}</strong>
                    {f.source ? ` from ${f.source}` : ''}
                    {f.method ? ` · ${f.method}` : ''}
                  </span>
                  <span className="history-when">last {formatDateTime(f.times[f.times.length - 1])}</span>
                  <span className="activity-badges">
                    <span className="alert-severity alert-severity-warning">{f.times.length} failed</span>
                  </span>
                </summary>
                <ol className="activity-timeline">
                  {[...f.times].reverse().map((t, i) => (
                    <li key={`${t}-${i}`} className="activity-step activity-step--bad">
                      <span className="history-when">{formatDateTime(t)}</span>
                      <span className="alert-severity alert-severity-warning">Failed</span>
                    </li>
                  ))}
                </ol>
              </details>
            ))}
          </div>
        )
      ) : shown.length === 0 ? (
        <div className="panel-empty activity-empty">
          {sessions.length
            ? 'No sessions match.'
            : 'No activity reported yet — needs unidash-agent with activity auditing on.'}
        </div>
      ) : (
        <div className="activity-sessions">
          {shown.map((s) => (
            <details key={s.id} className="activity-session-row">
              <summary>
                <span className="activity-who">
                  <strong>{s.user || '—'}</strong>
                  {s.source ? ` from ${s.source}` : ''}
                  {s.method ? ` · ${s.method}` : ''}
                </span>
                <span className="history-when">
                  {s.start ? formatDateTime(s.start) : 'sign-in not seen'} →{' '}
                  {s.end ? formatDateTime(s.end) : 'still signed in'}
                </span>
                <span className="activity-badges">
                  {s.commands > 0 && (
                    <span className="alert-severity alert-severity-none">
                      {s.commands} command{s.commands === 1 ? '' : 's'}
                    </span>
                  )}
                  {s.elevations > 0 && (
                    <span className="alert-severity alert-severity-info">
                      {s.elevations} elevation{s.elevations === 1 ? '' : 's'}
                    </span>
                  )}
                </span>
              </summary>
              <ol className="activity-timeline">
                {s.events.map((e) => (
                  <li key={e.id} className={`activity-step activity-step--${ROW_KIND[e.kind] || 'cmd'}`}>
                    <span className="history-when">{formatDateTime(e.at)}</span>
                    <span className={`alert-severity alert-severity-${activitySeverity(e.kind)}`}>
                      {activityKindLabel(e.kind)}
                    </span>
                    {e.detail &&
                      (e.kind === 'command' || e.kind === 'elevation' ? (
                        <code className="activity-detail-full">{e.detail}</code>
                      ) : (
                        <span className="activity-reason">{e.detail}</span>
                      ))}
                  </li>
                ))}
              </ol>
            </details>
          ))}
        </div>
      )}
    </section>
  )
}
