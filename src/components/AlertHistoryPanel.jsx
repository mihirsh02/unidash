import { useMemo, useState } from 'react'
import { useQueryRangeMany, useRefresh } from '../hooks/usePrometheus'
import {
  HISTORY_POINTS,
  HISTORY_RANGES,
  foldEpisodes,
  historyQuery,
  historyStep,
  timelineLanes,
} from '../lib/alertHistory'
import { formatDateTime, formatDuration } from '../lib/format'
import { HistoryIcon } from './Icons'
import InfoTip from './InfoTip'

// The list stops here and says how many more; a machine that flapped all
// month is summed up by the strip above it better than by 400 rows.
const MAX_ROWS = 40

const SEVERITY_FILL = { critical: 'var(--crit-mark)', warning: 'var(--warn-mark)', info: 'var(--info-mark)' }

/**
 * One lane per alert, a bar per episode, across the whole range.
 *
 * The bars are drawn in a 1000-unit-wide viewBox stretched to the lane's
 * width (preserveAspectRatio none), so they are placed by time exactly
 * whatever width the panel has - and nothing in the SVG is text, so nothing
 * is stretched out of shape. The names and the time labels are ordinary
 * HTML beside and under it.
 */
function Timeline({ lanes, start, end }) {
  const mid = start + (end - start) / 2
  return (
    <div className="history-timeline" role="img" aria-label={`Timeline of ${lanes.length} alert${lanes.length === 1 ? '' : 's'}`}>
      {lanes.map((lane) => (
        <div key={lane.alertname} className="history-lane">
          <span className="history-lane-name" title={lane.alertname}>
            {lane.alertname}
          </span>
          <svg className="history-lane-bars" viewBox="0 0 1000 10" preserveAspectRatio="none" aria-hidden="true">
            <rect x="0" y="4.5" width="1000" height="1" className="history-lane-rule" />
            {lane.bars.map((bar) => (
              <rect
                key={bar.episode.from}
                x={bar.x * 1000}
                y="1"
                width={bar.width * 1000}
                height="8"
                rx="1"
                fill={SEVERITY_FILL[bar.severity] || 'var(--text-faint)'}
              >
                <title>
                  {`${lane.alertname} · ${bar.severity || 'no severity'} · ${formatDateTime(bar.episode.from)} · ${
                    bar.episode.firing ? 'still firing' : formatDuration(bar.episode.duration)
                  }`}
                </title>
              </rect>
            ))}
          </svg>
        </div>
      ))}
      <div className="history-lane" aria-hidden="true">
        <span />
        <div className="history-axis">
          <span>{formatDateTime(start)}</span>
          <span>{formatDateTime(mid)}</span>
          <span>now</span>
        </div>
      </div>
    </div>
  )
}

/**
 * What fired on this machine, and for how long: the last day, week or month.
 *
 * From Prometheus's own record of its alerts (lib/alertHistory.js), through
 * the same scoped range endpoint as the charts, so an account sees the
 * history of exactly the machines it can see. Its own range, not the page's:
 * the page's is for charts and is usually an hour, which is no history at
 * all. Re-asked once a minute rather than on every tick - a month does not
 * change in fifteen seconds.
 */
export default function AlertHistoryPanel({ server }) {
  const [rangeMinutes, setRangeMinutes] = useState(HISTORY_RANGES[1].minutes)
  const { at } = useRefresh()
  const endSeconds = Math.floor(at / 60_000) * 60
  const step = historyStep(rangeMinutes)
  const { rows } = useQueryRangeMany({ history: historyQuery(server.id, step) }, rangeMinutes, endSeconds, HISTORY_POINTS)
  const { data, loading, error, window: span } = rows('history')

  const start = span.start * 1000
  const end = span.end * 1000
  const episodes = useMemo(() => foldEpisodes(data, { step: span.step, start, end }), [data, span.step, start, end])
  const lanes = useMemo(() => timelineLanes(episodes, { start, end }), [episodes, start, end])
  const label = HISTORY_RANGES.find((r) => r.minutes === rangeMinutes)?.label || ''

  return (
    <section className="panel history-panel" aria-labelledby={`history-${server.id}`}>
      <div className="panel-head">
        <div className="panel-title">
          <HistoryIcon />
          <span id={`history-${server.id}`}>Alert history</span>
          {/* Only once there is something whose start and end it qualifies. */}
          {!error && episodes.length > 0 && (
            <InfoTip label="About alert history">
              Start and end are known to within {formatDuration(span.step)}: the history is read in steps of that length.
            </InfoTip>
          )}
        </div>
        <div className="history-range" role="group" aria-label="History range">
          {HISTORY_RANGES.map((r) => (
            <button
              key={r.minutes}
              type="button"
              className={`history-range-btn${r.minutes === rangeMinutes ? ' active' : ''}`}
              aria-pressed={r.minutes === rangeMinutes}
              onClick={() => setRangeMinutes(r.minutes)}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : loading && !data.length ? (
        <div className="panel-empty">Reading the last {label} of alerts…</div>
      ) : episodes.length === 0 ? (
        <div className="panel-empty">Nothing fired on this server in the last {label}.</div>
      ) : (
        <>
          <p className="history-summary">
            {episodes.length} episode{episodes.length === 1 ? '' : 's'} in the last {label}
            {episodes.some((e) => e.firing) ? ', one or more still firing' : ''}.
          </p>
          <Timeline lanes={lanes} start={start} end={end} />
          <ul className="history-list">
            {episodes.slice(0, MAX_ROWS).map((e) => (
              <li key={`${e.alertname}|${e.from}`} className="history-row">
                <span className={`alert-severity alert-severity-${e.severity || 'none'}`}>{e.severity || '—'}</span>
                <span className="history-name">{e.alertname}</span>
                <span className="history-when">{formatDateTime(e.from)}</span>
                <span className="history-len">
                  {e.firing ? <span className="finding-tag finding-tag--crit">still firing</span> : formatDuration(e.duration)}
                </span>
              </li>
            ))}
          </ul>
          {episodes.length > MAX_ROWS && (
            <p className="field-hint">…and {episodes.length - MAX_ROWS} earlier.</p>
          )}
        </>
      )}
    </section>
  )
}
