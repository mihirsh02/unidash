import { useState } from 'react'
import InfoTip from './InfoTip'
import TimeSeriesChart from './TimeSeriesChart'

// Eight colours for eight lines, in rank order: the heaviest group always
// takes the first. The palette the rest of the page hashes names into has
// six, so two of eight processes would share one and the legend could not
// tell them apart.
const RANKED = ['#3fd68b', '#5aa9ff', '#ffb454', '#e7656e', '#c792ea', '#7fdbca', '#ff8a5b', '#8b9cf9']

const MEASURES = [
  { id: 'cpu', label: 'CPU', unit: 'percent' },
  { id: 'memory', label: 'Memory', unit: 'bytes' },
]

/** The chart's series from one range answer: named by group, heaviest first. */
function topSeries(data, key) {
  const peak = (points) => points.reduce((m, p) => (p.v > m ? p.v : m), -Infinity)
  return data
    .map(({ metric, points }) => ({ name: metric[key] || metric.name || metric.groupname || '?', points, peak: peak(points) }))
    .sort((a, b) => b.peak - a.peak || a.name.localeCompare(b.name))
    .map(({ name, points }, i) => ({ name, points, color: RANKED[i % RANKED.length] }))
}

/**
 * "Top processes": the machine's heaviest process groups (Linux) or services
 * (Windows) over the page's range, one line each, CPU or memory. The answer
 * to "what was using the CPU at 03:00?" - hover at 03:00 and the readout
 * lists every line's value at that moment.
 *
 * Its two queries ride in the page's chart batch (ServerDetail), so the
 * toggle switches between answers already on hand rather than asking again.
 * The ranking is metrics.js topProcessesQuery's.
 *
 * @param readings  { cpu, memory }: each a slice of the range batch
 * @param title     "Top processes" or "Top services", from the dialect
 * @param usageKey  the label naming a group: groupname or name
 */
export default function TopProcessesPanel({ readings, title, usageKey, windows = false }) {
  const [measure, setMeasure] = useState('cpu')
  const active = MEASURES.find((m) => m.id === measure)
  const { data, loading, error, window: span } = readings[measure]
  const series = topSeries(data, usageKey)

  // Neither measure has anything - process-exporter not installed, or the
  // service collector off. Nothing to draw, and saying so in an empty box
  // is a question rather than information (see ChartPanel).
  const empty = (m) => !readings[m].loading && !readings[m].error && readings[m].data.length === 0
  if (MEASURES.every((m) => empty(m.id))) return null

  return (
    <section className="panel chart-panel top-processes" aria-label={title}>
      <div className="panel-head">
        {/* The CPU/Memory switch sits beside the title, not at the right end
            of the head: the top-right corner belongs to the chart's own
            Separate button (TimeSeriesChart), which is positioned there on
            every multi-series chart and sat on top of the switch. */}
        <div className="panel-title">
          <span className="panel-dot" style={{ background: RANKED[0] }} />
          <span>{title}</span>
          <InfoTip label={`About ${title.toLowerCase()}`}>
            {series.length ? `The ${series.length} heaviest by their peak over the range. ` : ''}
            {measure === 'cpu' ? 'CPU is a share of one core. ' : windows ? 'Memory is the working set. ' : 'Memory is the resident set. '}
            {windows
              ? 'Services that share one svchost process each show that process, which the exporter cannot split.'
              : ''}
          </InfoTip>
          <div className="top-processes-toggle" role="group" aria-label="Measure">
            {MEASURES.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`ghost-btn top-processes-measure${measure === m.id ? ' is-on' : ''}`}
                aria-pressed={measure === m.id}
                onClick={() => setMeasure(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>
        {loading && <span className="panel-loading">loading…</span>}
      </div>
      {error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : (
        <TimeSeriesChart
          series={series}
          unit={active.unit}
          height={220}
          loading={loading}
          window={span}
          title={`${title} · ${active.label}`}
          stacked
        />
      )}
    </section>
  )
}
