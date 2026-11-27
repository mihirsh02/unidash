import { useState } from 'react'
import { seriesName } from '../lib/prometheus'
import { colorForLabel, formatValue } from '../lib/format'
import { useAdHocQuery } from '../hooks/usePrometheus'
import { QueryIcon } from './Icons'
import TimeSeriesChart from './TimeSeriesChart'

const SAMPLE_QUERIES = [
  'up{job="unidash"}',
  '100 - (avg by (instance) (rate(windows_cpu_time_total{mode="idle"}[5m])) * 100)',
  '100 - (avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)',
  'rate(windows_net_bytes_received_total[5m])',
]

// Ad-hoc PromQL explorer. `input` is what is being typed; `submitted` is what
// actually runs, so a half-written expression is never sent. The nonce lets
// Run re-issue an unchanged expression.
export default function QueryPanel({ rangeMinutes }) {
  const [input, setInput] = useState(SAMPLE_QUERIES[0])
  const [submitted, setSubmitted] = useState({ query: SAMPLE_QUERIES[0], nonce: 0 })
  const [mode, setMode] = useState('graph')

  const { data, loading, error } = useAdHocQuery(
    submitted.query,
    mode,
    rangeMinutes,
    submitted.nonce
  )

  const run = (query) => {
    setInput(query)
    setSubmitted((prev) => ({ query, nonce: prev.nonce + 1 }))
  }

  const series = (data.series || []).map(({ metric, points }) => {
    const label = seriesName(metric)
    return { name: label, color: colorForLabel(label), points }
  })
  const rows = data.rows

  return (
    <section className="panel query-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--query">
          <QueryIcon />
          <span>PromQL</span>
        </div>
        <div className="query-mode">
          <button
            type="button"
            className={mode === 'graph' ? 'active' : ''}
            onClick={() => setMode('graph')}
          >
            Graph
          </button>
          <button
            type="button"
            className={mode === 'table' ? 'active' : ''}
            onClick={() => setMode('table')}
          >
            Table
          </button>
        </div>
      </div>

      <form
        className="query-form"
        onSubmit={(e) => {
          e.preventDefault()
          run(input)
        }}
      >
        <input name="query"
          className="query-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Enter PromQL expression…"
          spellCheck={false}
        />
        <button type="submit" className="query-run" disabled={loading}>
          Run
        </button>
      </form>

      <div className="query-samples">
        {SAMPLE_QUERIES.map((q) => (
          <button key={q} type="button" className="query-sample" onClick={() => run(q)}>
            {q.length > 46 ? `${q.slice(0, 46)}…` : q}
          </button>
        ))}
      </div>

      {error && <div className="panel-error query-error">{error}</div>}

      {loading ? (
        <div className="panel-empty">Running query…</div>
      ) : error ? null : mode === 'graph' ? (
        series.length ? (
          <TimeSeriesChart series={series} unit="raw" height={240} window={data.window} title="PromQL" />
        ) : (
          <div className="panel-empty">No series returned</div>
        )
      ) : rows && rows.length ? (
        <div className="query-table-wrap">
          <table className="query-table">
            <thead>
              <tr>
                <th>Labels</th>
                <th>Value</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={`${seriesName(row.metric)}-${i}`}>
                  <td className="query-table-labels">
                    {Object.entries(row.metric)
                      .map(([k, v]) => `${k}="${v}"`)
                      .join(', ') || '(no labels)'}
                  </td>
                  <td className="query-table-value">{formatValue(row.value, 'raw')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="panel-empty">No rows returned</div>
      )}
    </section>
  )
}
