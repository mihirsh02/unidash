import { useEffect, useMemo, useState } from 'react'

import { useRefresh } from '../hooks/prometheus/refresh'
import { EVENT_KINDS, actorsOf, eventSentence, eventWhen, fetchEvents } from '../lib/handled'

/**
 * The Active alerts panel's "Handled" tab: who acknowledged or silenced
 * what, and who took it back, over the last 7 or 30 days, newest first.
 *
 * Asked for on the refresh clock like the list beside it, and confined, like
 * it, to the machines the grid is showing (`nameOf` answers for exactly
 * those). The API has already left out what this account may not see.
 */
export default function HandledList({ days, person, nameOf, inView, onPeople }) {
  const { tick } = useRefresh()
  const [answer, setAnswer] = useState({ events: null, error: null })

  useEffect(() => {
    let cancelled = false
    fetchEvents({ days })
      .then((body) => {
        if (!cancelled) setAnswer({ events: body?.events || [], error: null })
      })
      .catch((err) => {
        if (!cancelled) setAnswer((a) => ({ events: a.events, error: err.message }))
      })
    return () => {
      cancelled = true
    }
  }, [days, tick])

  const inGrid = useMemo(() => (answer.events || []).filter(inView), [answer.events, inView])
  const people = useMemo(() => actorsOf(inGrid), [inGrid])
  useEffect(() => onPeople?.(people), [people, onPeople])
  const rows = person ? inGrid.filter((e) => e.by === person) : inGrid

  if (answer.events == null) {
    return answer.error ? <div className="panel-empty panel-error">{answer.error}</div> : <div className="panel-empty">Loading…</div>
  }
  if (!rows.length) {
    return (
      <div className="panel-empty">
        {person
          ? `${person} has handled nothing here in the last ${days} days.`
          : `Nothing acknowledged or silenced here in the last ${days} days. Kept for 30 days.`}
      </div>
    )
  }
  return (
    <ul className="handled-list">
      {rows.map((e) => {
        const kind = EVENT_KINDS[e.kind] || { badge: e.kind, tone: 'lift' }
        return (
          <li key={e.id} className="handled-row">
            <span className={`news-kind news-kind--${kind.tone}`}>{kind.badge}</span>
            <span className="handled-text">
              {eventSentence(e, nameOf)}
              {e.note && <span className="news-note"> — “{e.note}”</span>}
            </span>
            <span className="handled-when">{eventWhen(e)}</span>
          </li>
        )
      })}
    </ul>
  )
}
