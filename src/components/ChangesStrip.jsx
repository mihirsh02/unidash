import { useEffect } from 'react'
import useChanges from '../hooks/useChanges'
import { useRefresh } from '../hooks/usePrometheus'
import useStoredState from '../hooks/useStoredState'
import { eventText, MIN_WINDOW } from '../lib/changes'
import { formatDateTime, formatRelative, formatTime } from '../lib/format'
import { formatRoute } from '../lib/route'

// The dot's colour says which way it went: red for bad news, green for good,
// neutral for the inventory's own comings and goings.
const TONE = { down: 'crit', alerting: 'warn', up: 'ok', resolved: 'ok', added: 'info', removed: 'neutral' }

/**
 * The row itself. "What changed": one row of chips above the board, newest first, each a link
 * to the machine it is about - "vx-db down 23m ago", "HighMemoryLinux on nas
 * resolved 5m ago" - and a Dismiss that marks everything on it as seen.
 *
 * The row does not wrap: it is one line at every width, and the chips scroll
 * sideways inside it when there are more than fit, so it is always the same
 * height and never pushes the board further than one row.
 *
 * Links rather than buttons: the route is the hash (lib/route.js), so a chip
 * is an ordinary link to a server's page - it opens in a new tab like any
 * other, and the app's hash listener handles the ordinary click.
 *
 * @param events  foldChanges' events, newest first
 * @param more    how many were left off
 * @param since   the window's start, in ms
 */
export function ChangesRow({ events, more = 0, since, onDismiss }) {
  const { at: now } = useRefresh()
  // The last hour needs no time on it; a longer window says where it starts.
  const lastHour = now - since <= (MIN_WINDOW + 60) * 1000
  const label = lastHour ? 'Last hour' : `Since ${formatTime(since)}`

  return (
    <section className="changes-strip" aria-label="What changed">
      <span className="changes-strip-label" title={`Changes since ${formatDateTime(since)}`}>
        {label}
      </span>
      {/* Focusable, and named: a long list scrolls sideways, and a keyboard
          has to be able to reach it to scroll it - its chips are links only
          when there is a page to go to (axe, scrollable-region-focusable). */}
      <ul className="changes-list" tabIndex={0} aria-label="Changes, newest first">
        {events.map((event) => {
          const text = eventText(event, formatRelative((now - event.at) / 1000))
          const chip = (
            <>
              <span className={`changes-dot changes-dot--${TONE[event.kind] || 'neutral'}`} aria-hidden="true" />
              {text}
            </>
          )
          return (
            <li key={`${event.kind}|${event.serverId}|${event.alert || ''}`}>
              {event.link ? (
                <a
                  className="changes-chip"
                  href={formatRoute({ view: 'server', id: event.serverId })}
                  title={formatDateTime(event.at)}
                >
                  {chip}
                </a>
              ) : (
                <span className="changes-chip" title={`${formatDateTime(event.at)} · no longer in the inventory`}>
                  {chip}
                </span>
              )}
            </li>
          )
        })}
        {more > 0 && <li className="changes-more">and {more} more</li>}
      </ul>
      <button
        type="button"
        className="link-btn changes-dismiss"
        onClick={onDismiss}
        title="Mark all of these as seen"
      >
        Dismiss
      </button>
    </section>
  )
}

const isBoolean = (v) => typeof v === 'boolean'

/** The row the strip takes, empty: the same height, nothing in it. */
const Placeholder = () => <div className="changes-strip changes-strip--pending" aria-hidden="true" />

/**
 * The strip as the overview mounts it (ChangesSlot): asks what changed
 * (hooks/useChanges.js) and draws the row when anything did, nothing when
 * not.
 *
 * Whether it was drawn is remembered for the next load (`changesShown`), once
 * the answer is in. `heldOpen` is that memory from the load before: while the
 * first answer is still out, the row is held open for it rather than left to
 * push the board down when it lands.
 */
export default function ChangesStrip({ fleet, answeredAt, heldOpen = false }) {
  const { events, more, since, settled, dismiss } = useChanges(fleet, answeredAt)
  const [, setShown] = useStoredState('changesShown', heldOpen, isBoolean)
  const shown = events.length > 0
  useEffect(() => {
    if (settled) setShown(shown)
  }, [settled, shown, setShown])

  if (!shown) return !settled && heldOpen ? <Placeholder /> : null
  return <ChangesRow events={events} more={more} since={since} onDismiss={dismiss} />
}
