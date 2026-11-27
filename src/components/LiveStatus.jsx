import { useState } from 'react'

/**
 * What a screen reader is told without being asked: the number of alerts
 * firing when it changes, and the connection going and coming back.
 *
 * Only on a change. The page refreshes every few seconds, and a live region
 * that spoke on every tick would drown out everything else the reader does.
 * The first answer is not a change either - it sets the baseline silently, so
 * opening the page does not open with an announcement.
 *
 * @param firing  alerts firing now, or null until the first answer
 * @param lost    the API or Prometheus has stopped answering
 */
export default function LiveStatus({ firing, lost }) {
  const [last, setLast] = useState({ firing, lost, message: '' })

  // Worked out while rendering rather than in an effect: it is state derived
  // from props, and React allows a component to update its own state here.
  // A count that goes back to unknown keeps the last one, so this can never
  // update on every render.
  const count = firing ?? last.firing
  if (count !== last.firing || lost !== last.lost) {
    const parts = []
    if (lost !== last.lost) {
      parts.push(lost ? 'Connection lost. Showing the last data received; retrying.' : 'Connection restored.')
    }
    if (count != null && last.firing != null && count !== last.firing) {
      parts.push(count === 0 ? 'No alerts firing.' : `${count} ${count === 1 ? 'alert' : 'alerts'} firing.`)
    }
    setLast({ firing: count, lost, message: parts.length ? parts.join(' ') : last.message })
  }

  return (
    <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
      {last.message}
    </div>
  )
}
