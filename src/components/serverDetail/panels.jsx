// The server page's two kinds of panel: a chart, and a stat card, each
// drawn from its slice of the page's batch (`reading`: its rows, whether
// they are loading, its error). See ServerDetail.jsx for the batches.

import { seriesName } from '../../lib/prometheus'
import { colorForLabel, thresholdStatus } from '../../lib/format'
import StatCard from '../StatCard'
import TimeSeriesChart from '../TimeSeriesChart'

export function ChartPanel({ title, reading, unit, color }) {
  const { data, loading, answered, error, window: span } = reading

  // One series takes the panel's colour. Several - a disk per mountpoint, a
  // NIC per interface, a sensor per part - each take their own, or the legend
  // is a list of names next to identical swatches and the lines cannot be
  // told apart.
  const series = data.map(({ metric, points }) => {
    const name = seriesName(metric, title)
    return { name, color: data.length > 1 ? colorForLabel(name) : color, points }
  })

  // A chart with nothing to draw is not shown. The panel list is what the
  // exporter *could* report; what this host actually reports is only known
  // once the answer is back, and an empty box saying "No data" for a sensor
  // the machine does not have is a question, not information. It stays
  // while the FIRST answer is in flight so the grid does not jump - and only
  // then: the window moves on every refresh, so `loading` is true on every
  // tick, and an empty chart that came back each time was the memory
  // temperatures on a laptop with no DIMM sensor blinking every few seconds.
  if (!error && series.length === 0 && (!loading || answered)) return null

  return (
    <section className="panel chart-panel">
      <div className="panel-head">
        <div className="panel-title">
          <span className="panel-dot" style={{ background: color }} />
          <span>{title}</span>
        </div>
        {loading && <span className="panel-loading">loading…</span>}
      </div>
      {error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : (
        <TimeSeriesChart series={series} unit={unit} height={190} loading={loading} window={span} title={title} />
      )}
    </section>
  )
}

export function StatPanel({ id, title, reading, unit, color, thresholds, note }) {
  const { data, error } = reading

  const value = data.length ? Math.max(...data.map((d) => d.value)) : null

  return (
    <StatCard
      id={id}
      title={title}
      value={value}
      unit={unit}
      color={color}
      status={thresholds ? thresholdStatus(value, thresholds) : null}
      error={error}
      note={note}
    />
  )
}
