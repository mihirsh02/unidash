package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib"
)

// Database metrics, served at /metrics?module=db&name=<name> for each
// database in the config. Names and labels match postgres_exporter and
// mysqld_exporter for the series UniDash reads. SQL Server needs no entry
// here: its counters come with the host page (mssql_windows.go).

var dbPool = struct {
	sync.Mutex
	m map[string]*sql.DB
}{m: map[string]*sql.DB{}}

func openDB(d Database) (*sql.DB, error) {
	dbPool.Lock()
	defer dbPool.Unlock()
	if db, ok := dbPool.m[d.Name]; ok {
		return db, nil
	}
	pw := ""
	if d.PasswordFile != "" {
		pw = readFile(d.PasswordFile)
	}
	var driver, dsn string
	switch d.Engine {
	case "postgres":
		port := cmp(d.Port, 5432)
		u := url.URL{Scheme: "postgres", User: url.UserPassword(d.User, pw), Host: net.JoinHostPort(d.Host, strconv.Itoa(port)),
			Path: "/" + cmpS(d.DBName, "postgres"), RawQuery: "sslmode=" + cmpS(d.SSLMode, "prefer") + "&connect_timeout=5&application_name=unidash-agent"}
		driver, dsn = "pgx", u.String()
	case "mysql":
		c := mysql.NewConfig()
		c.User, c.Passwd, c.Net = d.User, pw, "tcp"
		c.Addr = net.JoinHostPort(d.Host, strconv.Itoa(cmp(d.Port, 3306)))
		c.Timeout, c.ReadTimeout = 5*time.Second, 10*time.Second
		if d.SSLMode != "" {
			c.TLSConfig = d.SSLMode // "true", "skip-verify", "preferred"
		}
		driver, dsn = "mysql", c.FormatDSN()
	default:
		return nil, fmt.Errorf("unknown engine %q", d.Engine)
	}
	db, err := sql.Open(driver, dsn)
	if err != nil {
		return nil, err
	}
	// One idle connection per database: scrapes are serial and cheap.
	db.SetMaxOpenConns(1)
	db.SetConnMaxIdleTime(5 * time.Minute)
	dbPool.m[d.Name] = db
	return db, nil
}

func cmp(v, def int) int {
	if v == 0 {
		return def
	}
	return v
}

func cmpS(v, def string) string {
	if v == "" {
		return def
	}
	return v
}

func collectDatabase(m *Metrics, cfg *Config, name string) {
	for _, d := range cfg.Databases {
		if d.Name != name {
			continue
		}
		up := "pg_up"
		if d.Engine == "mysql" {
			up = "mysql_up"
		}
		db, err := openDB(d)
		if err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if err = db.PingContext(ctx); err == nil {
				if d.Engine == "mysql" {
					err = collectMySQL(ctx, m, db)
				} else {
					err = collectPostgres(ctx, m, db)
				}
			}
		}
		if err != nil {
			log.Printf("database %s: %v", d.Name, err)
			m.Gauge(up, nil, 0)
			return
		}
		m.Gauge(up, nil, 1)
		return
	}
}

// rows runs a query and hands each row's columns, as strings, to fn.
func rows(ctx context.Context, db *sql.DB, fn func([]string), q string, args ...any) error {
	r, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return err
	}
	defer r.Close()
	cols, _ := r.Columns()
	vals := make([]sql.NullString, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for r.Next() {
		if err := r.Scan(ptrs...); err != nil {
			return err
		}
		s := make([]string, len(vals))
		for i, v := range vals {
			s[i] = v.String
		}
		fn(s)
	}
	return r.Err()
}

// ---- Postgres -------------------------------------------------------------

func collectPostgres(ctx context.Context, m *Metrics, db *sql.DB) error {
	err := rows(ctx, db, func(r []string) {
		m.Gauge("pg_settings_max_connections", nil, atof(r[0]))
		m.Gauge("pg_static", L("short_version", r[1], "version", r[2]), 1)
	}, `SELECT current_setting('max_connections'), current_setting('server_version'), version()`)
	if err != nil {
		return err
	}
	rows(ctx, db, func(r []string) {
		l := L("datname", r[0], "state", r[1], "application_name", r[2], "backend_type", r[3], "wait_event_type", r[4])
		m.Gauge("pg_stat_activity_count", l, atof(r[5]))
		m.Gauge("pg_stat_activity_max_tx_duration", l, atof(r[6]))
	}, `SELECT COALESCE(datname,''), COALESCE(state,''), COALESCE(application_name,''), COALESCE(backend_type,''),
	          COALESCE(wait_event_type,''), count(*), COALESCE(max(EXTRACT(EPOCH FROM now() - xact_start)), 0)
	     FROM pg_stat_activity GROUP BY 1, 2, 3, 4, 5`)
	rows(ctx, db, func(r []string) {
		l := L("datname", r[0])
		m.Counter("pg_stat_database_blks_hit", l, atof(r[1]))
		m.Counter("pg_stat_database_blks_read", l, atof(r[2]))
		m.Counter("pg_stat_database_deadlocks", l, atof(r[3]))
		m.Counter("pg_stat_database_xact_commit", l, atof(r[4]))
		m.Counter("pg_stat_database_xact_rollback", l, atof(r[5]))
	}, `SELECT datname, blks_hit, blks_read, deadlocks, xact_commit, xact_rollback FROM pg_stat_database WHERE datname IS NOT NULL`)
	rows(ctx, db, func(r []string) {
		m.Gauge("pg_database_size_bytes", L("datname", r[0]), atof(r[1]))
	}, `SELECT datname, pg_database_size(datname) FROM pg_database WHERE datallowconn AND NOT datistemplate`)
	return rows(ctx, db, func(r []string) {
		m.Gauge("pg_replication_is_replica", nil, atof(r[0]))
		m.Gauge("pg_replication_lag_seconds", nil, atof(r[1]))
	}, `SELECT pg_is_in_recovery()::int,
	           CASE WHEN NOT pg_is_in_recovery() THEN 0
	                ELSE GREATEST(0, COALESCE(EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp()), 0)) END`)
}

// ---- MySQL / MariaDB --------------------------------------------------------

var mysqlStatus = map[string]bool{
	"threads_connected": true, "questions": true, "innodb_buffer_pool_read_requests": true,
	"innodb_buffer_pool_reads": true, "innodb_deadlocks": true, "innodb_row_lock_current_waits": true,
}

func collectMySQL(ctx context.Context, m *Metrics, db *sql.DB) error {
	err := rows(ctx, db, func(r []string) {
		if k := strings.ToLower(r[0]); mysqlStatus[k] {
			m.Gauge("mysql_global_status_"+k, nil, atof(r[1]))
		}
	}, `SHOW GLOBAL STATUS`)
	if err != nil {
		return err
	}
	vars := map[string]string{}
	rows(ctx, db, func(r []string) { vars[strings.ToLower(r[0])] = r[1] },
		`SHOW GLOBAL VARIABLES WHERE Variable_name IN ('max_connections','version','version_comment','innodb_version')`)
	m.Gauge("mysql_global_variables_max_connections", nil, atof(vars["max_connections"]))
	m.Gauge("mysql_version_info", L("innodb_version", vars["innodb_version"], "version", vars["version"], "version_comment", vars["version_comment"]), 1)

	rows(ctx, db, func(r []string) {
		m.Counter("mysql_info_schema_innodb_metrics_lock_lock_deadlocks_total", nil, atof(r[0]))
	}, `SELECT COUNT FROM information_schema.INNODB_METRICS WHERE NAME = 'lock_deadlocks'`)

	// Only threads 10 minutes or more into their state, as UniDash's
	// mysqld_exporter was configured (processlist.min_time=600).
	rows(ctx, db, func(r []string) {
		l := L("command", strings.ToLower(r[0]), "state", sanitizeState(r[1]))
		m.Gauge("mysql_info_schema_processlist_threads", l, atof(r[2]))
		m.Gauge("mysql_info_schema_processlist_seconds", l, atof(r[3]))
	}, `SELECT COMMAND, COALESCE(STATE,''), COUNT(*), SUM(TIME) FROM information_schema.processlist
	     WHERE ID != connection_id() AND TIME >= 600 GROUP BY 1, 2`)

	rows(ctx, db, func(r []string) {
		for i, comp := range []string{"data_length", "index_length", "data_free"} {
			m.Gauge("mysql_info_schema_table_size", L("schema", r[0], "table", r[1], "component", comp), atof(r[2+i]))
		}
	}, `SELECT TABLE_SCHEMA, TABLE_NAME, COALESCE(DATA_LENGTH,0), COALESCE(INDEX_LENGTH,0), COALESCE(DATA_FREE,0)
	     FROM information_schema.tables
	    WHERE TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')`)

	collectMySQLReplica(ctx, m, db)
	return nil
}

var mysqlReplicaCols = map[string]bool{
	"slave_io_running": true, "slave_sql_running": true, "replica_io_running": true, "replica_sql_running": true,
	"seconds_behind_master": true, "seconds_behind_source": true,
}

func collectMySQLReplica(ctx context.Context, m *Metrics, db *sql.DB) {
	for _, q := range []string{"SHOW REPLICA STATUS", "SHOW SLAVE STATUS"} {
		r, err := db.QueryContext(ctx, q)
		if err != nil {
			continue // older servers know only the second spelling
		}
		cols, _ := r.Columns()
		vals := make([]sql.NullString, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if r.Next() && r.Scan(ptrs...) == nil {
			for i, c := range cols {
				k := strings.ToLower(c)
				if !mysqlReplicaCols[k] {
					continue
				}
				v := vals[i].String
				switch v {
				case "Yes":
					v = "1"
				case "No", "Connecting":
					v = "0"
				}
				if f, err := strconv.ParseFloat(v, 64); err == nil {
					m.Gauge("mysql_slave_status_"+k, nil, f)
				}
			}
		}
		r.Close()
		return
	}
}

func sanitizeState(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return "unknown"
	}
	return strings.NewReplacer(" ", "_", "-", "_").Replace(s)
}
