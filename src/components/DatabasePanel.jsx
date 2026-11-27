import { useState } from 'react'
import useAuth from '../hooks/useAuth'
import { useQueryMany, useQueryRangeMany } from '../hooks/usePrometheus'
import {
  DB_ENGINES,
  MAX_DATABASES,
  THROUGHPUT_UNIT,
  databaseLabel,
  databaseQueries,
  databaseRangeQueries,
  databaseStatus,
  databasesProblem,
  dbKey,
  growthOf,
  keyOfMetric,
  panelDatabases,
  readingsFor,
} from '../lib/databaseMetrics'
import { colorForLabel, formatBytes, formatDuration, levelFor } from '../lib/format'
import Skeleton from './Skeleton'
import TimeSeriesChart from './TimeSeriesChart'
import { DatabaseIcon, PlusIcon, XIcon } from './Icons'
import InfoTip from './InfoTip'

// DatabaseConnectionsNearLimit's line, as a share: the meter turns amber
// where the rule starts counting, and red well before the refusals begin.
const CONNECTION_LEVELS = { warn: 85, crit: 95 }

const percent = (ratio) => (ratio == null ? null : ratio * 100)
const pct = (v) => `${v.toFixed(v >= 99.95 || v < 10 ? 1 : 0)}%`

/** "+1.2 GB over the range", "no change", or nothing without two points. */
function growthText(growth) {
  if (growth == null) return null
  if (Math.abs(growth) < 1) return 'no change over the range'
  return `${growth > 0 ? '+' : '−'}${formatBytes(Math.abs(growth))} over the range`
}

/** Connections against the maximum, as the temperature bars are drawn. */
function ConnectionsMeter({ used, max }) {
  if (used == null) return null
  if (!max) {
    return (
      <div className="db-fact-line">
        <span className="db-fact-label">Connections</span>
        <span className="db-fact-value">{Math.round(used).toLocaleString()}</span>
      </div>
    )
  }
  const share = (used / max) * 100
  const level = levelFor(share, CONNECTION_LEVELS)
  return (
    <div className="meter db-meter">
      <div className="meter-head">
        <span className="meter-label">Connections</span>
        <span className={`meter-value${level ? ` text-${level}` : ''}`}>
          {Math.round(used).toLocaleString()} / {Math.round(max).toLocaleString()}
        </span>
      </div>
      <div
        className="meter-track"
        role="meter"
        aria-label="Connections in use"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.round(used)}
      >
        <div className={`meter-fill${level ? ` fill-${level}` : ''}`} style={{ width: `${Math.min(100, share)}%` }} />
      </div>
    </div>
  )
}

/** The facts under the meter, each only when its engine reports it. */
function facts(db, r, growth) {
  const rows = []
  const hit = percent(r.cacheHit)
  if (hit != null && Number.isFinite(hit)) rows.push(['Cache hit ratio', pct(hit), hit < 90 ? 'warn' : null])
  if (r.pageLife != null) rows.push(['Page life expectancy', formatDuration(r.pageLife), r.pageLife < 300 ? 'warn' : null])
  if (r.replica === 1) {
    rows.push(['Replication', r.lag != null ? `replica · ${formatDuration(r.lag)} behind` : 'replica', r.lag > 300 ? 'warn' : null])
  } else if (r.replica === 0 || (db.engine === 'mysql' && r.up === 1)) {
    rows.push(['Replication', 'primary', null])
  }
  if (r.size != null) {
    const g = growthText(growth)
    rows.push(['Size', `${formatBytes(r.size)}${g ? ` · ${g}` : ''}`, null])
  }
  if (r.deadlocks != null) {
    const n = Math.round(r.deadlocks)
    rows.push(['Deadlocks', n === 0 ? 'none over the range' : `${n} over the range`, n > 0 ? 'warn' : null])
  }
  if (r.longest != null) {
    rows.push(['Longest transaction', r.longest < 1 ? 'none open' : formatDuration(r.longest), r.longest > 600 ? 'warn' : null])
  } else if (db.engine === 'mysql' && r.up === 1) {
    // As provisioned, the processlist collector counts only queries that
    // have run ten minutes; no series means there are none.
    const n = Math.round(r.longQueries || 0)
    rows.push(['Queries over 10 min', n === 0 ? 'none' : String(n), n > 0 ? 'warn' : null])
  }
  if (r.lockWaits != null) {
    const n = Math.round(r.lockWaits)
    rows.push(['Waiting on locks', n === 0 ? 'none' : String(n), n > 5 ? 'warn' : null])
  }
  return rows
}

function DatabaseCard({ db, reading, growth, loading, onRemove, onList, busy }) {
  const status = databaseStatus(db, reading)
  const engine = DB_ENGINES[db.engine]
  const rows = facts(db, reading, growth)
  // Why a card has no figures, behind the "i" beside what it says instead.
  const note =
    status.state === 'exporter' ? (
      <>
        Prometheus cannot reach {engine?.exporter} on this machine, so nothing is known about the database.
        The agent answers for every database listed in its <code>agent.json</code>.
      </>
    ) : status.state === 'down' ? (
      'The agent answers, but cannot connect to the database: it is down, refusing the monitoring role, or out of connections.'
    ) : status.state === 'unknown' && !loading ? (
      db.engine === 'mssql'
        ? 'No SQL Server figures yet. The Windows agent reads them from the SQL Server performance counters once the service is running.'
        : `Nothing from ${engine?.exporter} yet. The agent needs this database in its config (agent.json, databases[], under this same name); Prometheus picks it up within seconds of it being listed.`
    ) : null
  return (
    <li className={`db-card db-${status.state}`}>
      <div className="db-card-head">
        <span className={`status-dot dot-${status.state === 'up' ? 'up' : status.state === 'down' ? 'down' : 'unknown'}`} />
        <span className="db-card-name">
          <strong>{engine?.label || db.engine}</strong>
          {db.name && <span className="db-card-label"> · {db.name}</span>}
        </span>
        <span className={`db-card-state${status.tone === 'none' ? '' : ` text-${status.tone}`}`}>{status.text}</span>
        {note && <InfoTip label={`Why ${status.text}`}>{note}</InfoTip>}
        {/* Only for someone who may change the row: the panel passes no
            handler otherwise, the way GatedAction leaves a control out. */}
        {onRemove && (
          <button
            type="button"
            className="icon-btn db-remove"
            onClick={onRemove}
            disabled={busy}
            aria-label={`Stop watching ${databaseLabel(db)}`}
            title="Take this database off the list: its exporter is no longer scraped"
          >
            <XIcon />
          </button>
        )}
      </div>
      <div className="db-card-sub">
        {reading.version ? `${engine?.label || db.engine} ${reading.version}` : engine?.exporter}
        {reading.edition ? ` · ${reading.edition}` : ''}
      </div>
      {note ? null : loading && status.state === 'unknown' ? (
        <Skeleton rows={3} />
      ) : (
        <>
          <ConnectionsMeter used={reading.connections} max={reading.maxConnections} />
          {rows.length > 0 && (
            <dl className="db-facts">
              {rows.map(([label, value, tone]) => (
                <div key={label} className="db-fact">
                  <dt>{label}</dt>
                  <dd className={tone ? `text-${tone}` : undefined}>{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      )}
      {onList && (
        <button type="button" className="link-btn db-list-it" onClick={onList} disabled={busy}>
          Add SQL Server to this machine’s databases
        </button>
      )}
    </li>
  )
}

/** The add form: an engine and a name. */
function AddDatabase({ server, listed, onAdd, busy }) {
  const choices = Object.entries(DB_ENGINES).filter(
    ([id]) => id !== 'mssql' || (server.os === 'windows' && !listed.some((d) => d.engine === 'mssql'))
  )
  const [engine, setEngine] = useState(choices[0]?.[0] || 'postgres')
  const [name, setName] = useState('')
  const chosen = DB_ENGINES[engine] || DB_ENGINES.postgres

  const submit = (e) => {
    e.preventDefault()
    // No port: the agent answers for every database on the machine's own.
    onAdd({ engine, name: name.trim() || null }, () => setName(''))
  }

  return (
    <form className="db-add" onSubmit={submit}>
      <select name="db-engine" value={engine} onChange={(e) => setEngine(e.target.value)} disabled={busy} aria-label="Database engine">
        {choices.map(([id, e]) => (
          <option key={id} value={id}>
            {e.label}
          </option>
        ))}
      </select>
      <input
        name="db-name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Name (optional), e.g. orders"
        maxLength={32}
        spellCheck={false}
        disabled={busy}
        aria-label="Database name"
      />
      <button type="submit" className="ghost-btn" disabled={busy} title={`Watch this machine's ${chosen.label} through ${chosen.exporter}`}>
        <PlusIcon />
        Add
      </button>
    </form>
  )
}

/**
 * The databases a machine runs, watched from inside: whether each is up,
 * its connections against the maximum, how much work it is doing, its cache,
 * replication, size, deadlocks and longest transaction.
 *
 * What the row lists (server.databases) decides what is asked; the answers
 * come from the database exporters (the unidash_db job) and, for SQL Server,
 * from the machine's own windows_exporter. Two batches of its own, the
 * queries in lib/databaseMetrics.js, read at the page's `asOf` like
 * everything else on it.
 *
 * Shown when the row lists a database or the machine reports SQL Server.
 * Otherwise only someone who may change the row sees it, as the way to add
 * one - an empty panel is not information for anybody else.
 */
export default function DatabasePanel({ server, rangeMinutes = 60, asOf = null, onDatabasesChange }) {
  const { canWrite } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [adding, setAdding] = useState(false)

  const instant = useQueryMany(databaseQueries(server, { rangeMinutes }), asOf)
  const ranges = useQueryRangeMany(databaseRangeQueries(server), rangeMinutes, asOf)

  // One role's rows, as readingsFor takes them.
  const dataOf = (role) => instant.rows(role).data
  const mssqlSeen = dataOf('up').some((r) => r.metric?.engine === 'mssql')
  const listed = Array.isArray(server.databases) ? server.databases : []
  const shown = panelDatabases(server, mssqlSeen)
  const editable = canWrite && typeof onDatabasesChange === 'function'

  if (!shown.length && !editable) return null

  const save = async (next, after) => {
    const problem = databasesProblem(server, next)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onDatabasesChange(server, next)
      after?.()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const sizes = ranges.rows('size').data
  const throughput = ranges.rows('throughput')
  const series = throughput.data.map(({ metric, points }) => {
    const db = shown.find((d) => dbKey(d.engine, d.name) === keyOfMetric(metric)) || { engine: metric.engine }
    const name = `${databaseLabel(db)} · ${THROUGHPUT_UNIT[db.engine] || 'per second'}`
    return { name, color: colorForLabel(name), points }
  })

  return (
    <section className="panel database-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--neutral">
          <DatabaseIcon />
          <span>Databases</span>
        </div>
        <span className="panel-sub">
          {shown.length === 0 ? 'none listed' : shown.length === 1 ? 'one database' : `${shown.length} databases`}
        </span>
        {instant.loading && shown.length > 0 && <span className="panel-loading">loading…</span>}
      </div>

      {shown.length === 0 ? (
        <p className="db-empty">
          No databases listed. Add one to watch it from inside - connections, replication, locks and deadlocks - rather
          than only as the machine it runs on.
        </p>
      ) : (
        <ul className="db-list">
          {shown.map((db) => {
            const key = dbKey(db.engine, db.name)
            const reading = readingsFor(db, dataOf)
            const growth = growthOf(sizes.find((s) => keyOfMetric(s.metric) === key)?.points)
            return (
              <DatabaseCard
                key={key}
                db={db}
                reading={reading}
                growth={growth}
                loading={instant.loading}
                busy={busy}
                onRemove={editable && !db.unlisted ? () => save(listed.filter((d) => d !== db)) : null}
                onList={editable && db.unlisted ? () => save([...listed, { engine: 'mssql', port: null, name: null }]) : null}
              />
            )
          })}
        </ul>
      )}

      {series.length > 0 && (
        <div className="db-chart">
          <div className="db-chart-title">Work done a second</div>
          <TimeSeriesChart series={series} unit="count" height={160} loading={throughput.loading} window={throughput.window} title="Database work a second" />
        </div>
      )}

      {editable &&
        (listed.length >= MAX_DATABASES ? (
          <p className="address-limit">A machine lists at most {MAX_DATABASES} databases. Remove one to add another.</p>
        ) : adding || shown.length === 0 ? (
          <AddDatabase
            server={server}
            listed={listed}
            busy={busy}
            onAdd={(entry, after) =>
              save([...listed, entry], () => {
                after()
                setAdding(false)
              })
            }
          />
        ) : (
          <button type="button" className="link-btn db-add-open" onClick={() => setAdding(true)}>
            Add a database
          </button>
        ))}

      {error && <div className="panel-error address-error">{error}</div>}
    </section>
  )
}
