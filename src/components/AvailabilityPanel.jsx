import useAvailability from '../hooks/useAvailability'
import {
  AVAILABILITY_NOTE,
  WINDOWS,
  availabilityLevel,
  coverageText,
  downtimeText,
  formatPercent,
} from '../lib/availability'
import InfoTip from './InfoTip'

/**
 * The server page's Availability row: how much of the last 7 and 30 days
 * this machine answered, and for how long it did not. A strip under the stat
 * cards rather than two more of them - the cards are this instant, these are
 * the weeks behind it, and a reader should not have to work out which is
 * which.
 */
export default function AvailabilityPanel({ server }) {
  const { byServer, loading, error } = useAvailability(server.id)
  const mine = byServer[server.id] || {}

  return (
    <section className="panel availability-panel" aria-label="Availability">
      <div className="availability-head">
        <span className="panel-title">
          Availability
          <InfoTip label="About availability">{AVAILABILITY_NOTE}</InfoTip>
        </span>
        {loading && <span className="panel-loading">loading…</span>}
      </div>
      <div className="availability-figures">
        {WINDOWS.map((w) => {
          const a = mine[w.id]
          const level = availabilityLevel(a)
          const covered = coverageText(a, w.seconds)
          return (
            <div key={w.id} className={`availability-figure${level ? ` is-${level}` : ''}`}>
              <span className="availability-window">{w.label}</span>
              <span className="availability-value">{error ? '—' : a ? formatPercent(a.percent) : '—'}</span>
              <span className="availability-down">
                {error ? error : a ? [downtimeText(a), covered].filter(Boolean).join(' · ') : loading ? '' : 'No record yet'}
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}
