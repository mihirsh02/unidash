// The Databases panel's dialect (src/lib/databaseMetrics.js): one query per
// question for all of a machine's databases, each engine an arm, every answer
// grouped so the API can scope it and the panel can find its database in it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DB_ENGINES,
  databaseLabel,
  databaseQueries,
  databaseRangeQueries,
  databaseStatus,
  databasesProblem,
  dbKey,
  enginesOf,
  growthOf,
  keyOfMetric,
  panelDatabases,
  readingsFor,
} from '../src/lib/databaseMetrics.js'

const pgHost = { id: 'd1', os: 'linux', databases: [{ engine: 'postgres', port: 9187, name: 'orders' }] }
const myHost = { id: 'd2', os: 'linux', databases: [{ engine: 'mysql', port: 9104, name: null }] }
const sqlHost = { id: 'd3', os: 'windows', databases: [] }
const bare = { id: 'd4', os: 'linux', databases: [] }

const values = (q) => Object.values(q).filter(Boolean)

test('every query keeps server_id, engine and db_name, so the API can scope it and the panel can find its database', () => {
  for (const server of [pgHost, myHost, sqlHost]) {
    const q = databaseQueries(server)
    for (const [role, promql] of Object.entries(q)) {
      if (!promql || role === 'version') continue
      assert.match(promql, /^max by \(server_id, engine, db_name\) \(/, `${role}: ${promql}`)
    }
    for (const promql of values(databaseRangeQueries(server))) {
      assert.match(promql, /^round\(max by \(server_id, engine, db_name\) \(/, promql)
    }
  }
})

test('each machine is asked about only its own databases, through the unidash_db job', () => {
  const q = databaseQueries(pgHost)
  for (const promql of values(q)) {
    assert.ok(promql.includes('server_id="d1"'), promql)
    assert.ok(!promql.includes('mysql_'), `a Postgres machine is not asked about MySQL: ${promql}`)
    assert.ok(!promql.includes('windows_mssql_'), `nor, on Linux, about SQL Server: ${promql}`)
  }
  assert.ok(q.up.includes('pg_up{server_id="d1",job="unidash_db"}'))
  assert.ok(q.maxConnections.includes('pg_settings_max_connections{server_id="d1",job="unidash_db"}'))
})

test('the Postgres arms read postgres_exporter 0.20 names, per address before the fold', () => {
  const q = databaseQueries(pgHost, { rangeMinutes: 360 })
  assert.match(q.connections, /sum by \(server_id, engine, db_name, instance\) \(pg_stat_activity_count\{/)
  assert.match(q.cacheHit, /pg_stat_database_blks_hit/)
  assert.match(q.cacheHit, /pg_stat_database_blks_read/)
  assert.match(q.replica, /pg_replication_is_replica/)
  assert.match(q.lag, /pg_replication_lag_seconds/)
  assert.match(q.size, /pg_database_size_bytes/)
  // Deadlocks over the page's own range.
  assert.match(q.deadlocks, /increase\(pg_stat_database_deadlocks\{[^}]*\}\[360m\]\)/)
  // pg_dump and autovacuum hold long transactions by design.
  assert.match(q.longest, /application_name!="pg_dump"/)
  assert.match(q.longest, /backend_type!~"autovacuum\.\*"/)
  assert.match(q.lockWaits, /wait_event_type="Lock"/)
  assert.equal(q.longQueries, null, 'the MySQL-only question is not asked')
  assert.equal(q.pageLife, null)
  assert.match(databaseRangeQueries(pgHost).throughput, /pg_stat_database_xact_commit.*pg_stat_database_xact_rollback/)
})

test('the MySQL arms read both replica-status spellings and InnoDB for deadlocks', () => {
  const q = databaseQueries(myHost)
  assert.match(q.connections, /mysql_global_status_threads_connected/)
  assert.match(q.maxConnections, /mysql_global_variables_max_connections/)
  assert.match(q.lag, /seconds_behind_master.*seconds_behind_source/)
  assert.match(q.replica, /^max by \(server_id, engine, db_name\) \(group by/)
  assert.match(q.deadlocks, /mysql_info_schema_innodb_metrics_lock_lock_deadlocks_total/)
  assert.match(q.deadlocks, /mysql_global_status_innodb_deadlocks/)
  assert.match(q.longQueries, /mysql_info_schema_processlist_threads\{[^}]*command="query"/)
  assert.match(q.cacheHit, /innodb_buffer_pool_reads.*innodb_buffer_pool_read_requests/)
  assert.match(databaseRangeQueries(myHost).throughput, /rate\(mysql_global_status_questions/)
})

test('SQL Server is asked of every Windows machine and labelled as mssql', () => {
  assert.deepEqual(enginesOf(sqlHost), { postgres: false, mysql: false, mssql: true })
  const q = databaseQueries(sqlHost)
  assert.match(q.up, /label_replace\(min by \(server_id\) \(windows_mssql_collector_success\{server_id="d3"\}\), "engine", "mssql", "", ""\)/)
  assert.match(q.cacheHit, /windows_mssql_bufman_buffer_cache_hits\{[^}]*\} \/ windows_mssql_bufman_buffer_cache_lookups/)
  assert.match(q.pageLife, /windows_mssql_bufman_page_life_expectancy_seconds/)
  // Summed over lock resources without _Total, which would double them.
  assert.match(q.deadlocks, /windows_mssql_locks_deadlocks\{server_id="d3",resource!="_Total"\}/)
  assert.match(q.size, /windows_mssql_databases_data_files_size_bytes\{server_id="d3",database!="_Total"\}/)
  assert.match(q.longest, /windows_mssql_transactions_longest_transaction_running_seconds/)
  assert.equal(q.maxConnections, null, 'SQL Server publishes no ceiling')
  assert.equal(q.exporterUp, null, 'no exporter of its own to be down')
  assert.match(databaseRangeQueries(sqlHost).throughput, /windows_mssql_sqlstats_batch_requests/)
})

test('versions are asked raw, so the API can withhold them from a signed-out caller by name', () => {
  assert.equal(databaseQueries(pgHost).version, 'pg_static{server_id="d1",job="unidash_db"}')
  assert.equal(
    databaseQueries({ ...sqlHost, databases: [{ engine: 'mysql' }] }).version,
    'mysql_version_info{server_id="d3",job="unidash_db"} or windows_mssql_instance_info{server_id="d3"}'
  )
})

test('a Linux machine with no databases asks nothing at all', () => {
  assert.deepEqual(values(databaseQueries(bare)), [])
  assert.deepEqual(values(databaseRangeQueries(bare)), [])
})

test('a series finds its database by engine and name; SQL Server by its metric name', () => {
  assert.equal(keyOfMetric({ engine: 'postgres', db_name: 'orders' }), dbKey('postgres', 'orders'))
  assert.equal(keyOfMetric({ engine: 'mysql' }), 'mysql|')
  assert.equal(keyOfMetric({ __name__: 'windows_mssql_instance_info', version: '16.0' }), 'mssql|')
})

test('SQL Server the machine reports but the row does not list still gets a card', () => {
  assert.deepEqual(panelDatabases(sqlHost, false), [])
  assert.deepEqual(panelDatabases(sqlHost, true), [{ engine: 'mssql', port: null, name: null, unlisted: true }])
  const listed = { ...sqlHost, databases: [{ engine: 'mssql', port: null, name: 'erp' }] }
  assert.deepEqual(panelDatabases(listed, true), listed.databases)
})

test('readings are picked out of the batch per database', () => {
  const answers = {
    up: [{ metric: { engine: 'postgres', db_name: 'orders' }, value: 1 }, { metric: { engine: 'mysql' }, value: 0 }],
    version: [{ metric: { __name__: 'pg_static', engine: 'postgres', db_name: 'orders', short_version: '17.2.0' }, value: 1 }],
    connections: [{ metric: { engine: 'postgres', db_name: 'orders' }, value: 42 }],
  }
  const rows = (role) => answers[role] || []
  const r = readingsFor({ engine: 'postgres', name: 'orders' }, rows)
  assert.equal(r.up, 1)
  assert.equal(r.version, '17.2.0')
  assert.equal(r.connections, 42)
  assert.equal(r.lag, null)
  assert.equal(readingsFor({ engine: 'mysql', name: null }, rows).up, 0)
})

test('a status in a word: exporter unreachable, database down, up, or not heard from', () => {
  const pg = { engine: 'postgres' }
  assert.equal(databaseStatus(pg, { exporterUp: 0, up: null }).state, 'exporter')
  assert.equal(databaseStatus(pg, { exporterUp: 1, up: 0 }).state, 'down')
  assert.equal(databaseStatus(pg, { exporterUp: 1, up: 1 }).state, 'up')
  assert.equal(databaseStatus(pg, { exporterUp: null, up: null }).state, 'unknown')
  // SQL Server has no exporter of its own to be unreachable.
  assert.equal(databaseStatus({ engine: 'mssql' }, { exporterUp: 0, up: 1 }).state, 'up')
})

test('growth is the last reading less the first', () => {
  assert.equal(growthOf([{ t: 1, v: 100 }, { t: 2, v: 150 }, { t: 3, v: 180 }]), 80)
  assert.equal(growthOf([{ t: 1, v: 100 }]), null)
  assert.equal(growthOf([]), null)
})

test('the editor refuses what the API would, in its words', () => {
  const linux = { os: 'linux' }
  assert.equal(databasesProblem(linux, [{ engine: 'postgres' }]), null)
  assert.match(databasesProblem(linux, [{ engine: 'mssql' }]), /Windows machine/)
  assert.match(databasesProblem(linux, [{ engine: 'postgres' }, { engine: 'postgres', name: 'b' }]), /need a name each/)
  assert.equal(databasesProblem(linux, [{ engine: 'postgres', name: 'a', port: 9187 }, { engine: 'postgres', name: 'b', port: 9188 }]), null)
  assert.match(databasesProblem(linux, [{ engine: 'postgres', name: 'a', port: 9187 }, { engine: 'postgres', name: 'b', port: 9187 }]), /listed twice/)
  assert.match(databasesProblem(linux, [{ engine: 'mysql', name: 'bad"name' }]), /letters, digits/)
  assert.match(databasesProblem(linux, Array.from({ length: 5 }, (_, i) => ({ engine: 'postgres', name: `n${i}` }))), /at most 4/)
  assert.match(databasesProblem({ os: 'windows' }, [{ engine: 'mssql' }, { engine: 'mssql', name: 'x' }]), /listed once/)
})

test('labels read as the page writes them', () => {
  assert.equal(databaseLabel({ engine: 'postgres', name: 'orders' }), 'PostgreSQL · orders')
  assert.equal(databaseLabel({ engine: 'mssql' }), 'SQL Server')
  assert.equal(DB_ENGINES.mssql.port, null)
})
