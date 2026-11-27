import { formatBytes, formatDuration } from '../../lib/format'
import { compact, shown } from './format'
import { Row, Service } from './Service'

/**
 * The store behind accounts, domain grants and the audit log. It
 * is the one dependency whose failure is silent from the outside:
 * the fleet keeps drawing from Prometheus while sign-in and every
 * permission check quietly fall back to the read-only mirror.
 */
export default function DatabaseService({ db }) {
  const dbStats = db.stats
  return (
    <Service
      name="Database"
      up={db.reachable}
      version={db.stats?.version}
      note={db.error || 'Not answering. Running from the read-only mirror.'}
    >
      <Row label="Latency" value={`${db.latency_ms} ms`} tone={db.latency_ms > 50 ? 'warn' : null} />
      <Row label="Uptime" value={shown(dbStats?.uptime_seconds, formatDuration)} />
      <Row label="Size" value={shown(dbStats?.size_bytes, formatBytes)} />
      <Row
        label="Connections"
        value={shown(dbStats?.connections, (v) => `${v} of ${dbStats.max_connections}`)}
      />
      {/* The share of block reads served from shared_buffers. Below
          ~0.99 on a database this size means it is not resident and
          every query is paying for the disk. */}
      <Row
        label="Cache hit"
        value={shown(dbStats?.cache_hit_ratio, (v) => `${(v * 100).toFixed(1)}%`)}
        tone={dbStats?.cache_hit_ratio != null && dbStats.cache_hit_ratio < 0.95 ? 'warn' : null}
      />
      <Row label="Transactions" value={compact(dbStats?.commits)} />
      {/* Only shown once there are any: a permanent "0" earns no room. */}
      {dbStats?.rollbacks > 0 && <Row label="Rollbacks" value={compact(dbStats.rollbacks)} />}
      {dbStats?.deadlocks > 0 && <Row label="Deadlocks" value={compact(dbStats.deadlocks)} tone="crit" />}
      <Row
        label="Accounts"
        value={dbStats?.rows ? `${dbStats.rows.users ?? 0} users · ${dbStats.rows.domains ?? 0} domains` : '—'}
      />
      {dbStats?.rows?.audit_log != null && (
        <Row label="Audit entries" value={compact(dbStats.rows.audit_log)} />
      )}
    </Service>
  )
}
