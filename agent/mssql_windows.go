package main

import (
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// SQL Server, from its own performance counters — the same source as
// windows_exporter's mssql collector, so no login is needed. Every installed
// instance is found in the registry and labelled mssql_instance.

var procPdhGetRawCounterArray = pdh.NewProc("PdhGetRawCounterArrayW")

type pdhRawItem struct {
	Name          *uint16
	Status        uint32
	TimeLo, TimeH uint32
	_             uint32
	First, Second int64
	Multi         uint32
	_             uint32
}

// pdhRawArray returns raw (uncooked) values: cumulative counts for "/sec"
// counters, and numerator/base for ratios.
func pdhRawArray(path string) map[string][2]float64 {
	pdhMu.Lock()
	defer pdhMu.Unlock()
	q, c, ok := pdhCounter(path)
	if !ok {
		return nil
	}
	if r, _, _ := procPdhCollectQueryData.Call(q); r != 0 {
		return nil
	}
	var size, count uint32
	if r, _, _ := procPdhGetRawCounterArray.Call(c, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), 0); r != pdhMoreData || size == 0 {
		return nil
	}
	buf := make([]byte, size)
	if r, _, _ := procPdhGetRawCounterArray.Call(c, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&buf[0]))); r != 0 {
		return nil
	}
	out := map[string][2]float64{}
	for _, it := range unsafe.Slice((*pdhRawItem)(unsafe.Pointer(&buf[0])), count) {
		if it.Status == 0 {
			out[windows.UTF16PtrToString(it.Name)] = [2]float64{float64(it.First), float64(it.Second)}
		}
	}
	return out
}

// one returns the single instance of a counter without instances.
func one(path string) ([2]float64, bool) {
	for _, v := range pdhRawArray(path) {
		return v, true
	}
	return [2]float64{}, false
}

func mssqlInstances() map[string]string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Microsoft SQL Server\Instance Names\SQL`, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer k.Close()
	names, _ := k.ReadValueNames(0)
	out := map[string]string{}
	for _, n := range names {
		id, _, _ := k.GetStringValue(n)
		out[n] = id
	}
	return out
}

func collectMSSQL(m *Metrics) {
	for inst, id := range mssqlInstances() {
		obj := "SQLServer"
		if !strings.EqualFold(inst, "MSSQLSERVER") {
			obj = "MSSQL$" + inst
		}
		il := func(kv ...string) [][2]string { return L(append([]string{"mssql_instance", inst}, kv...)...) }
		setup := `SOFTWARE\Microsoft\Microsoft SQL Server\` + id + `\Setup`
		m.Gauge("windows_mssql_instance_info", il("edition", regString(setup, "Edition"), "version", regString(setup, "Version")), 1)

		ok := func(name string, good bool) {
			v := 0.0
			if good {
				v = 1
			}
			m.Gauge("windows_mssql_collector_success", il("collector", name), v)
		}

		r, good := one(`\` + obj + `:Buffer Manager\Buffer cache hit ratio`)
		if good {
			m.Gauge("windows_mssql_bufman_buffer_cache_hits", il(), r[0])
			m.Gauge("windows_mssql_bufman_buffer_cache_lookups", il(), r[1])
		}
		if p, ok2 := one(`\` + obj + `:Buffer Manager\Page life expectancy`); ok2 {
			m.Gauge("windows_mssql_bufman_page_life_expectancy_seconds", il(), p[0])
		}
		ok("bufman", good)

		u, good := one(`\` + obj + `:General Statistics\User Connections`)
		if good {
			m.Gauge("windows_mssql_genstats_user_connections", il(), u[0])
		}
		if b, ok2 := one(`\` + obj + `:General Statistics\Processes blocked`); ok2 {
			m.Gauge("windows_mssql_genstats_blocked_processes", il(), b[0])
		}
		ok("genstats", good)

		d := pdhRawArray(`\` + obj + `:Locks(*)\Number of Deadlocks/sec`)
		for res, v := range d {
			m.Counter("windows_mssql_locks_deadlocks", il("resource", res), v[0])
		}
		ok("locks", d != nil)

		br, good := one(`\` + obj + `:SQL Statistics\Batch Requests/sec`)
		if good {
			m.Counter("windows_mssql_sqlstats_batch_requests", il(), br[0])
		}
		ok("sqlstats", good)

		files := pdhRawArray(`\` + obj + `:Databases(*)\Data File(s) Size (KB)`)
		for db, v := range files {
			m.Gauge("windows_mssql_databases_data_files_size_bytes", il("database", db), v[0]*1024)
		}
		ok("databases", files != nil)

		lt, good := one(`\` + obj + `:Transactions\Longest Transaction Running Time`)
		if good {
			m.Gauge("windows_mssql_transactions_longest_transaction_running_seconds", il(), lt[0])
		}
		ok("transactions", good)
	}
}
