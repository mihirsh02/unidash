// ---------------------------------------------------------------------------
// Databases, from inside
// ---------------------------------------------------------------------------
// A server row may list the database servers it runs (backend models.py,
// DatabaseEntry): Postgres and MySQL, each watched by its own exporter and
// scraped by the `unidash_db` job with the machine's labels plus `engine` and
// `db_name`; and SQL Server, read by windows_exporter's mssql collector and
// arriving in the machine's own Windows scrape as windows_mssql_*.
//
// This is the Database panel's dialect, kept apart from metrics.js because it
// is not a dialect of the machine: one Windows host can run Postgres beside
// SQL Server. Each question is ONE query for all of a machine's databases,
// every engine an arm of it, answered one series per database - so the panel
// costs the same dozen queries whether a machine lists one database or four,
// and stays well inside a batch's 32.
//
// Every answer is grouped `by (server_id, engine, db_name)`. server_id because
// the API drops, for a scoped caller, any series it cannot attribute to one of
// their machines (redact.py, _in_scope); engine and db_name because they are
// how a series finds its database - the API refuses two databases of one
// engine on a machine without names to tell them apart, and the port, which
// would also do it, is shown to admins only. Addresses fold away as they do
// on the rest of the page: per address first, then the larger copy.
//
// Metric names are postgres_exporter 0.20.1's, mysqld_exporter 0.20.0's and
// windows_exporter 0.31.8's - read off their sources, and for Postgres off a
// live scrape - the versions agents/ pins. prometheus/alert.rules.yml
// (group unidash-database) reads the same series.
// ---------------------------------------------------------------------------

import { selector } from '../metrics.js'

/** The engines a row may list, in the order the editor offers them. */
// Every engine is read by the agent on the machine's own port: `exporter`
// is what the forms call the thing that answers, `port` is nothing to ask for.
export const DB_ENGINES = {
  postgres: { label: 'PostgreSQL', exporter: 'the agent (as postgres_exporter)', port: null },
  mysql: { label: 'MySQL', exporter: 'the agent (as mysqld_exporter)', port: null },
  mssql: { label: 'SQL Server', exporter: "the Windows agent's SQL Server counters", port: null },
}

/** backend models.MAX_DATABASES. */
export const MAX_DATABASES = 4

/** backend models._DB_NAME_RE: what a database's name may be. */
const DB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/

/** One database's identity on its machine: engine and name, never the port. */
export const dbKey = (engine, name) => `${engine}|${name || ''}`

/**
 * Which database a series belongs to. SQL Server's raw series carry no
 * `engine` (the collector's own labels only); the aggregated ones are given
 * one by label_replace below.
 */
export function keyOfMetric(metric = {}) {
  const engine = metric.engine || (String(metric.__name__ || '').startsWith('windows_mssql_') ? 'mssql' : '')
  return dbKey(engine, metric.db_name)
}

/** "PostgreSQL · orders", or just the engine for a database with no name. */
export function databaseLabel(db) {
  const engine = DB_ENGINES[db.engine]?.label || db.engine
  return db.name ? `${engine} · ${db.name}` : engine
}

/**
 * The databases the panel shows for a server: those the row lists, and - on
 * a Windows machine whose exporter already reports SQL Server but whose row
 * does not say so - that one too, so turning the collector on is enough to
 * be seen. `mssqlSeen` is whether any windows_mssql_* answer came back.
 */
export function panelDatabases(server, mssqlSeen = false) {
  const listed = Array.isArray(server?.databases) ? server.databases : []
  if (mssqlSeen && !listed.some((d) => d.engine === 'mssql')) {
    return [...listed, { engine: 'mssql', port: null, name: null, unlisted: true }]
  }
  return listed
}

const BY = 'server_id, engine, db_name'

/** A machine's databases, as a PromQL label filter for the unidash_db job. */
const dbScope = (server, extra = {}) => ({ server_id: server.id, job: 'unidash_db', ...extra })
/** SQL Server's series come from the fleet scrape; the id is enough. */
const hostScope = (server, extra = {}) => ({ server_id: server.id, ...extra })

const perAddress = (expr) => `sum by (${BY}, instance) (${expr})`
const asMssql = (expr) => `label_replace(${expr}, "engine", "mssql", "", "")`
/** SQL Server over all its instances on the machine, one copy per address. */
const mssqlSum = (expr) => asMssql(`max by (server_id) (sum by (server_id, instance) (${expr}))`)
const mssqlMax = (expr) => asMssql(`max by (server_id) (${expr})`)
const mssqlMin = (expr) => asMssql(`min by (server_id) (${expr})`)

/** Which engines' arms a server's queries carry. */
export function enginesOf(server) {
  const listed = new Set((server?.databases || []).map((d) => d.engine))
  return {
    postgres: listed.has('postgres'),
    mysql: listed.has('mysql'),
    // Asked of every Windows machine, listed or not: see panelDatabases.
    mssql: server?.os === 'windows' || listed.has('mssql'),
  }
}

/** `max by (server_id, engine, db_name) (arm or arm or ...)`, or null with no arms. */
function fold(arms) {
  const present = arms.filter(Boolean)
  return present.length ? `max by (${BY}) (${present.join(' or ')})` : null
}

/**
 * The panel's instant queries, keyed by role; a role none of the server's
 * engines answers is null, which a batch leaves out.
 *
 * `rangeMinutes` is the page's range, which the deadlock count is taken over.
 */
export function databaseQueries(server, { rangeMinutes = 60 } = {}) {
  const e = enginesOf(server)
  const pg = (name, extra) => (e.postgres ? selector(name, dbScope(server, extra)) : null)
  const my = (name, extra) => (e.mysql ? selector(name, dbScope(server, extra)) : null)
  const ms = (name, extra) => (e.mssql ? selector(name, hostScope(server, extra)) : null)
  const window = `[${Math.max(5, Math.round(rangeMinutes))}m]`
  const when = (cond, expr) => (cond ? expr : null)

  return {
    // The exporter's verdict on reaching the database; SQL Server's is its
    // collector reporting at all.
    up: fold([pg('pg_up'), my('mysql_up'), when(e.mssql, mssqlMin(ms('windows_mssql_collector_success')))]),
    // Whether Prometheus reaches the exporter itself. Not SQL Server's: that
    // is the machine's own scrape, which the page's Status card shows.
    exporterUp: when(e.postgres || e.mysql, `max by (${BY}) (${selector('up', dbScope(server))})`),
    // Raw, not aggregated: aggregation drops __name__, and the API withholds
    // these by name from a signed-out caller (redact.py, SPEC_METRIC_NAMES) -
    // an exact release is what says a server is worth attacking.
    version:
      [pg('pg_static'), my('mysql_version_info'), ms('windows_mssql_instance_info')].filter(Boolean).join(' or ') ||
      null,
    connections: fold([
      when(e.postgres, perAddress(pg('pg_stat_activity_count'))),
      my('mysql_global_status_threads_connected'),
      when(e.mssql, mssqlSum(ms('windows_mssql_genstats_user_connections'))),
    ]),
    // SQL Server publishes no ceiling (its `user connections` setting), so
    // its connections are a count without a meter.
    maxConnections: fold([pg('pg_settings_max_connections'), my('mysql_global_variables_max_connections')]),
    // Share of page reads served from memory, 0..1.
    cacheHit: fold([
      when(
        e.postgres,
        `${perAddress(`rate(${pg('pg_stat_database_blks_hit')}[5m])`)} / (${perAddress(
          `rate(${pg('pg_stat_database_blks_hit')}[5m])`
        )} + ${perAddress(`rate(${pg('pg_stat_database_blks_read')}[5m])`)})`
      ),
      when(
        e.mysql,
        `1 - rate(${my('mysql_global_status_innodb_buffer_pool_reads')}[5m]) / rate(${my(
          'mysql_global_status_innodb_buffer_pool_read_requests'
        )}[5m])`
      ),
      when(
        e.mssql,
        mssqlMin(`${ms('windows_mssql_bufman_buffer_cache_hits')} / ${ms('windows_mssql_bufman_buffer_cache_lookups')}`)
      ),
    ]),
    pageLife: when(e.mssql, fold([mssqlMin(ms('windows_mssql_bufman_page_life_expectancy_seconds'))])),
    // 1 on a replica. MySQL has no flag: a server that answers replica
    // status at all is one.
    replica: fold([
      pg('pg_replication_is_replica'),
      when(
        e.mysql,
        `group by (${BY}, instance) (${[
          'mysql_slave_status_seconds_behind_master',
          'mysql_slave_status_seconds_behind_source',
          'mysql_slave_status_slave_io_running',
          'mysql_slave_status_replica_io_running',
        ]
          .map((n) => my(n))
          .join(' or ')})`
      ),
    ]),
    lag: fold([
      pg('pg_replication_lag_seconds'),
      my('mysql_slave_status_seconds_behind_master'),
      my('mysql_slave_status_seconds_behind_source'),
    ]),
    // Every database on the server, added up. MySQL's comes from the
    // info_schema.tables collector, which is off by default (it is per
    // table); without it the size is simply not reported.
    size: fold([
      when(e.postgres, perAddress(pg('pg_database_size_bytes'))),
      when(e.mysql, perAddress(my('mysql_info_schema_table_size'))),
      when(e.mssql, mssqlSum(ms('windows_mssql_databases_data_files_size_bytes', { database: ['!=', '_Total'] }))),
    ]),
    deadlocks: fold([
      when(e.postgres, perAddress(`increase(${pg('pg_stat_database_deadlocks')}${window})`)),
      when(e.mysql, `increase(${my('mysql_info_schema_innodb_metrics_lock_lock_deadlocks_total')}${window})`),
      when(e.mysql, `increase(${my('mysql_global_status_innodb_deadlocks')}${window})`),
      when(e.mssql, mssqlSum(`increase(${ms('windows_mssql_locks_deadlocks', { resource: ['!=', '_Total'] })}${window})`)),
    ]),
    // The oldest open transaction, in seconds. pg_dump and autovacuum hold
    // long ones by design, as DatabaseLongRunningQuery says.
    longest: fold([
      pg('pg_stat_activity_max_tx_duration', { application_name: ['!=', 'pg_dump'], backend_type: ['!~', 'autovacuum.*'] }),
      when(e.mssql, mssqlMax(ms('windows_mssql_transactions_longest_transaction_running_seconds'))),
    ]),
    // MySQL has no oldest-transaction figure; its exporter, as provisioned,
    // counts the queries running ten minutes or more.
    longQueries: when(e.mysql, fold([perAddress(my('mysql_info_schema_processlist_threads', { command: 'query' }))])),
    lockWaits: fold([
      when(e.postgres, perAddress(pg('pg_stat_activity_count', { wait_event_type: 'Lock' }))),
      my('mysql_global_status_innodb_row_lock_current_waits'),
      when(e.mssql, mssqlSum(ms('windows_mssql_genstats_blocked_processes'))),
    ]),
  }
}

/**
 * The panel's range queries: work done a second (Postgres transactions,
 * MySQL queries, SQL Server batches - each engine's own measure of load), and
 * the size over the range, for its growth.
 */
export function databaseRangeQueries(server) {
  const e = enginesOf(server)
  const pg = (name) => (e.postgres ? selector(name, dbScope(server)) : null)
  const my = (name) => (e.mysql ? selector(name, dbScope(server)) : null)
  const ms = (name, extra) => (e.mssql ? selector(name, hostScope(server, extra)) : null)
  const when = (cond, expr) => (cond ? expr : null)
  const rounded = (expr, to) => (expr ? `round(${expr}, ${to})` : null)
  return {
    throughput: rounded(
      fold([
        when(
          e.postgres,
          perAddress(`rate(${pg('pg_stat_database_xact_commit')}[5m]) + rate(${pg('pg_stat_database_xact_rollback')}[5m])`)
        ),
        when(e.mysql, `rate(${my('mysql_global_status_questions')}[5m])`),
        when(e.mssql, mssqlSum(`rate(${ms('windows_mssql_sqlstats_batch_requests')}[5m])`)),
      ]),
      0.01
    ),
    size: rounded(
      fold([
        when(e.postgres, perAddress(pg('pg_database_size_bytes'))),
        when(e.mysql, perAddress(my('mysql_info_schema_table_size'))),
        when(e.mssql, mssqlSum(ms('windows_mssql_databases_data_files_size_bytes', { database: ['!=', '_Total'] }))),
      ]),
      1
    ),
  }
}

/** What each engine's throughput is a count of. */
export const THROUGHPUT_UNIT = { postgres: 'transactions/s', mysql: 'queries/s', mssql: 'batches/s' }

/**
 * One database's readings, from the panel's answers: `{ key: value }` for
 * every role that answered for it. `rows(role)` is the batch's slice.
 */
export function readingsFor(db, rows) {
  const key = dbKey(db.engine, db.name)
  const pick = (role) => rows(role).find((r) => keyOfMetric(r.metric) === key)
  const value = (role) => pick(role)?.value ?? null
  const version = rows('version').find((r) => keyOfMetric(r.metric) === key)?.metric
  return {
    up: value('up'),
    exporterUp: value('exporterUp'),
    version: version ? version.short_version || version.version || null : null,
    edition: version?.edition || null,
    connections: value('connections'),
    maxConnections: value('maxConnections'),
    cacheHit: value('cacheHit'),
    pageLife: value('pageLife'),
    replica: value('replica'),
    lag: value('lag'),
    size: value('size'),
    deadlocks: value('deadlocks'),
    longest: value('longest'),
    longQueries: value('longQueries'),
    lockWaits: value('lockWaits'),
  }
}

/** Growth over a size series: last minus first, or null with fewer than two points. */
export function growthOf(points = []) {
  const real = points.filter((p) => Number.isFinite(p.v))
  if (real.length < 2) return null
  return real[real.length - 1].v - real[0].v
}

/**
 * How one database stands, in a word and a tone: the exporter unreachable,
 * the database refusing it, up, or not heard from at all yet.
 */
export function databaseStatus(db, reading) {
  if (db.engine !== 'mssql' && reading.exporterUp === 0) return { state: 'exporter', text: 'exporter not answering', tone: 'warn' }
  if (reading.up === 0) return { state: 'down', text: 'down', tone: 'crit' }
  if (reading.up === 1) return { state: 'up', text: 'up', tone: 'ok' }
  return { state: 'unknown', text: 'no readings yet', tone: 'none' }
}

/**
 * Check a list the editor is about to send, in the API's words. Returns the
 * reason it would be refused, or null.
 */
export function databasesProblem(server, list) {
  if (list.length > MAX_DATABASES) return `A machine lists at most ${MAX_DATABASES} databases.`
  const seen = new Map()
  const targets = new Set()
  for (const db of list) {
    if (!DB_ENGINES[db.engine]) return `Unknown engine: ${db.engine}`
    // Only a port somebody can see: everyone but an admin is sent none
    // (redact.py), and guessing the default for those would call an admin's
    // custom port a clash. The API checks the real ones either way.
    const port = db.engine === 'mssql' ? null : db.port
    if (port != null) {
      if (targets.has(`${db.engine}:${port}`)) {
        return `${DB_ENGINES[db.engine].label} on port ${port} is listed twice; one exporter answers for every database on that server.`
      }
      targets.add(`${db.engine}:${port}`)
    }
    if (db.engine === 'mssql' && server.os !== 'windows') return 'SQL Server can only be listed on a Windows machine.'
    if (db.name && !DB_NAME_RE.test(db.name)) return 'A name may use letters, digits, spaces and _ . - (32 at most).'
    const names = seen.get(db.engine) || []
    names.push(db.name || '')
    seen.set(db.engine, names)
  }
  for (const [engine, names] of seen) {
    if (names.length < 2) continue
    if (engine === 'mssql') return 'SQL Server is listed once; that covers every instance on the machine.'
    if (names.includes('') || new Set(names).size < names.length) {
      return `Two ${DB_ENGINES[engine].label} servers on one machine need a name each, and different ones.`
    }
  }
  return null
}
