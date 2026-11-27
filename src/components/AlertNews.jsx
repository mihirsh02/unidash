import { useEffect, useRef, useState } from 'react'

import { EVENT_KINDS, eventSentence, eventWhen } from '../lib/handled'

/** How long a card stays when nobody is pointing at it. */
const CARD_MS = 10_000

function Badge({ kind }) {
  const k = EVENT_KINDS[kind] || { badge: kind, tone: 'lift' }
  return <span className={`news-kind news-kind--${k.tone}`}>{k.badge}</span>
}

/**
 * One card: what somebody else just did. It goes after CARD_MS, and waits
 * while the pointer is on it (or focus is in it), so a card being read is
 * not taken away mid-sentence.
 */
function NewsCard({ event, nameOf, onOpen, onDismiss }) {
  const [held, setHeld] = useState(false)
  const timer = useRef(null)
  useEffect(() => {
    if (held) return undefined
    timer.current = setTimeout(() => onDismiss(event.id), CARD_MS)
    return () => clearTimeout(timer.current)
  }, [held, event.id, onDismiss])
  const hold = () => setHeld(true)
  const release = () => setHeld(false)
  return (
    <div
      className={`news-card news-card--${EVENT_KINDS[event.kind]?.tone || 'lift'}`}
      onPointerEnter={hold}
      onPointerLeave={release}
      onFocus={hold}
      onBlur={release}
    >
      <Badge kind={event.kind} />
      <span className="news-text">
        {eventSentence(event, nameOf)}
        {event.note && <span className="news-note"> — “{event.note}”</span>}
      </span>
      {event.server_id && onOpen && nameOf(event.server_id) && (
        <button type="button" className="news-btn" onClick={() => onOpen(event.server_id)}>
          Open
        </button>
      )}
      <button type="button" className="news-btn news-close" aria-label="Dismiss" onClick={() => onDismiss(event.id)}>
        ×
      </button>
    </div>
  )
}

/**
 * The cards, at the top centre of the page, newest last. Fixed, so they
 * cover rather than move what is under them; announced politely, so a
 * screen reader hears them without losing its place.
 */
export function NewsCards({ cards, nameOf, onOpen, onDismiss }) {
  return (
    <div className="news-cards" role="status" aria-live="polite">
      {cards.map((e) => (
        <NewsCard key={e.id} event={e} nameOf={nameOf} onOpen={onOpen} onDismiss={onDismiss} />
      ))}
    </div>
  )
}

/** The most rows the away card lists before it says how many more. */
const AWAY_ROWS = 6

/**
 * "While you were away": what other people did about the alerts of this
 * account's servers since it last looked. Above the overview until "Mark
 * seen"; the account's last-seen is kept on the server, so another browser
 * will not say it again.
 */
export function AwayCard({ events, nameOf, onOpen, onDismiss }) {
  if (!events.length) return null
  const rest = events.length - AWAY_ROWS
  return (
    <section className="away-card" aria-label="While you were away">
      <div className="away-head">
        <span className="away-title">While you were away · {events.length}</span>
        <button type="button" className="news-btn" onClick={onDismiss}>
          Mark seen
        </button>
      </div>
      <ul className="away-list">
        {events.slice(0, AWAY_ROWS).map((e) => (
          <li key={e.id} className="away-row">
            <Badge kind={e.kind} />
            {e.server_id && onOpen && nameOf(e.server_id) ? (
              <button type="button" className="away-text away-open" onClick={() => onOpen(e.server_id)}>
                {eventSentence(e, nameOf)}
              </button>
            ) : (
              <span className="away-text">{eventSentence(e, nameOf)}</span>
            )}
            {e.note && <span className="news-note away-note">“{e.note}”</span>}
            <span className="away-when">{eventWhen(e)}</span>
          </li>
        ))}
      </ul>
      {rest > 0 && <div className="away-more">and {rest} more, under Active alerts › Handled</div>}
    </section>
  )
}
