import { formatDuration } from '../../lib/format'
import { compact } from './format'
import { Row, Service } from './Service'

/**
 * What is slow RIGHT NOW. The Prometheus histogram covers all of
 * time and cannot say which route regressed ten minutes ago; this
 * ring of recent requests can, and it names the slowest one by its
 * correlation id so the log can be searched for exactly that one.
 */
export default function ApiPerformance({ perf }) {
  return (
    <Service name="API performance" up version={null} note="" showState={false}>
      <Row
        label="Recent requests"
        value={
          perf.window.requests
            ? `${compact(perf.window.requests)} in ${formatDuration(perf.window.window_seconds)}`
            : 'none yet'
        }
      />
      <Row label="In flight" value={compact(perf.in_flight)} />
      {perf.window.routes.slice(0, 3).map((r) => (
        <Row
          key={`${r.method} ${r.route}`}
          label={`${r.method} ${r.route}`}
          value={`p95 ${r.p95_ms} ms`}
          tone={r.errors ? 'crit' : r.p95_ms > 1000 ? 'warn' : null}
        />
      ))}
      {perf.window.slowest?.[0] && (
        <Row
          label="Slowest"
          value={`${perf.window.slowest[0].ms} ms · ${perf.window.slowest[0].request_id}`}
        />
      )}
    </Service>
  )
}
