import { useEffect, useState } from 'react'
import BoardPanel from './BoardPanel'
import useAuth from '../hooks/useAuth'
import { useRefresh } from '../hooks/usePrometheus'
import { signedInNow } from '../lib/activity'
import { formatDateTime } from '../lib/format'
import { ClockIcon } from './Icons'

// Rows the dev server shows while no agent has posted a sign-in yet, so the
// card can be seen with something in it. Never in a production build.
const SAMPLE = import.meta.env?.DEV
  ? [
      { server_id: 'sample-1', server_name: 'web-01', session: 'a', user: 'ann', method: 'ssh', source: '10.0.0.9', at: new Date(Date.now() - 42 * 60e3).toISOString() },
      { server_id: 'sample-2', server_name: 'db-01', session: 'b', user: 'root', method: 'console', source: null, at: new Date(Date.now() - 3 * 3600e3).toISOString() },
      { server_id: 'sample-3', server_name: 'ad-02', session: 'c', user: 'CORP\\mihir', method: 'rdp', source: '192.168.0.23', at: new Date(Date.now() - 9 * 60e3).toISOString() },
    ]
  : null

/**
 * Who is signed in to the fleet right now, one row per open session, from
 * GET /api/activity/signed-in (backend/app/api/activity.py): the servers the
 * account may change, which is who may read activity at all. Drawn for
 * accounts that can write; a viewer gets no card, not an empty one. Re-read
 * on the shared refresh tick, like the panels beside it.
 */
export default function SignedInPanel({ onOpenServer }) {
  const { canWrite } = useAuth()
  const { at } = useRefresh()
  const [sessions, setSessions] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    if (!canWrite) return undefined
    const ctl = new AbortController()
    signedInNow(ctl.signal)
      .then((body) => {
        const rows = body?.sessions || []
        setSessions(rows.length || !SAMPLE ? rows : SAMPLE)
        setError(null)
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return
        if (SAMPLE) setSessions(SAMPLE)
        else setError(err?.message || 'Cannot read who is signed in')
      })
    return () => ctl.abort()
  }, [canWrite, at])

  if (!canWrite) return null
  const n = sessions?.length || 0

  return (
    <BoardPanel className="panel panel--wide signed-in-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--neutral">
          <ClockIcon />
          <span>Signed in now</span>
        </div>
        <span className="panel-sub">
          {sessions == null ? 'sessions open on the fleet' : n === 0 ? 'nobody' : `${n} ${n === 1 ? 'session' : 'sessions'}`}
          {sessions === SAMPLE && SAMPLE ? ' · sample data' : ''}
        </span>
      </div>
      <div className="host-list">
        {error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : sessions == null ? (
          <div className="panel-empty">Reading sign-ins…</div>
        ) : n === 0 ? (
          <div className="panel-empty">Nobody is signed in to any server right now.</div>
        ) : (
          <ul className="signed-in-list">
            {sessions.map((s) => (
              <li key={`${s.server_id}|${s.session}`} className="signed-in-row">
                <span className="activity-who">
                  <strong>{s.user || 'unknown'}</strong>
                  {' on '}
                  <button type="button" className="link-btn" onClick={() => onOpenServer?.(s.server_id)}>
                    {s.server_name}
                  </button>
                </span>
                <span className="panel-sub">
                  {s.method ? `${s.method} · ` : ''}
                  {s.source ? `from ${s.source} · ` : ''}since {formatDateTime(s.at)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </BoardPanel>
  )
}
