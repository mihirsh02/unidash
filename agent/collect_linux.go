package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	defaultPort       = 9100
	defaultConfigPath = "/etc/unidash/agent.json"
	defaultStateDir   = "/var/lib/unidash"
	osName            = "linux"
	slowInterval      = 60 * time.Minute
	userHZ            = 100.0 // USER_HZ is 100 on every Linux arch Go supports
)

// Root of /proc and /sys, overridable so tests can point at fixtures.
var procfs, sysfs = "/proc", "/sys"

func collectHost(m *Metrics) {
	collectCPU(m)
	collectCPUPressure(m)
	collectMeminfo(m)
	collectFilesystems(m)
	collectDisks(m)
	collectNetdev(m)
	collectLoad(m)
	collectUname(m)
	collectOSRelease(m)
	collectDMI(m)
	collectSystemd(m)
	collectProcesses(m)
	collectTemperatures(m)
	m.Gauge("node_exporter_build_info", L("version", version), 1)
}

// ---- CPU ------------------------------------------------------------------

// collectCPUPressure is the kernel's CPU pressure (PSI, Linux 4.20+): how long
// runnable tasks waited for a CPU - the CPU's latency, which neither load nor
// utilisation shows. node_exporter's name; absent where the kernel has no PSI.
//
//	some avg10=0.00 avg60=0.00 avg300=0.00 total=123456   (total in µs)
func collectCPUPressure(m *Metrics) {
	b, err := os.ReadFile(procfs + "/pressure/cpu")
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(b), "\n") {
		fs := strings.Fields(line)
		if len(fs) == 0 || fs[0] != "some" {
			continue
		}
		for _, f := range fs[1:] {
			if v, ok := strings.CutPrefix(f, "total="); ok {
				m.Counter("node_pressure_cpu_waiting_seconds_total", nil, atof(v)/1e6)
			}
		}
	}
}

var cpuModes = []string{"user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"}

func collectCPU(m *Metrics) {
	f, err := os.Open(procfs + "/stat")
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fs := strings.Fields(sc.Text())
		switch {
		case len(fs) > 1 && strings.HasPrefix(fs[0], "cpu") && fs[0] != "cpu":
			cpu := fs[0][3:]
			for i, mode := range cpuModes {
				if i+1 < len(fs) {
					m.Counter("node_cpu_seconds_total", L("cpu", cpu, "mode", mode), atof(fs[i+1])/userHZ)
				}
			}
		case len(fs) == 2 && fs[0] == "btime":
			m.Gauge("node_boot_time_seconds", nil, atof(fs[1]))
		}
	}

	// node_cpu_info: one series per logical CPU.
	b, _ := os.ReadFile(procfs + "/cpuinfo")
	for _, block := range strings.Split(string(b), "\n\n") {
		kv := map[string]string{}
		for _, line := range strings.Split(block, "\n") {
			if k, v, ok := strings.Cut(line, ":"); ok {
				kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
			}
		}
		if _, ok := kv["processor"]; !ok {
			continue
		}
		m.Gauge("node_cpu_info", L(
			"cpu", kv["processor"], "core", kv["core id"], "package", kv["physical id"],
			"vendor", kv["vendor_id"], "family", kv["cpu family"], "model", kv["model"],
			"model_name", kv["model name"], "stepping", kv["stepping"],
		), 1)
	}
}

// ---- Memory ---------------------------------------------------------------

func collectMeminfo(m *Metrics) {
	want := map[string]bool{"MemTotal": true, "MemAvailable": true, "SwapTotal": true, "SwapFree": true}
	b, _ := os.ReadFile(procfs + "/meminfo")
	for _, line := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok || !want[k] {
			continue
		}
		fs := strings.Fields(v)
		if len(fs) == 0 {
			continue
		}
		n := atof(fs[0])
		if len(fs) > 1 && fs[1] == "kB" {
			n *= 1024
		}
		m.Gauge("node_memory_"+k+"_bytes", nil, n)
	}
}

// ---- Filesystems ----------------------------------------------------------

// Same exclusions as node_exporter's defaults, plus network filesystems: a
// dead NFS server would hang statfs, and UniDash ignores them anyway.
var (
	ignoredFSTypes = regexp.MustCompile(`^(autofs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|rpc_pipefs|securityfs|selinuxfs|squashfs|erofs|sysfs|tracefs|nfs.*|cifs|smb.*|fuse\..*|ceph|glusterfs)$`)
	ignoredMounts  = regexp.MustCompile(`^/(dev|proc|run/credentials/.+|sys|var/lib/docker/.+|var/lib/containers/storage/.+)($|/)`)
)

func collectFilesystems(m *Metrics) {
	b, _ := os.ReadFile(procfs + "/1/mounts")
	if len(b) == 0 {
		b, _ = os.ReadFile(procfs + "/mounts")
	}
	seen := map[string]bool{}
	for _, line := range strings.Split(string(b), "\n") {
		fs := strings.Fields(line)
		if len(fs) < 3 {
			continue
		}
		dev, mp, typ := fs[0], unescapeMount(fs[1]), fs[2]
		if ignoredFSTypes.MatchString(typ) || ignoredMounts.MatchString(mp) || seen[mp] {
			continue
		}
		seen[mp] = true
		var st syscall.Statfs_t
		if syscall.Statfs(mp, &st) != nil {
			continue
		}
		l := L("device", dev, "fstype", typ, "mountpoint", mp)
		m.Gauge("node_filesystem_size_bytes", l, float64(st.Blocks)*float64(st.Bsize))
		m.Gauge("node_filesystem_avail_bytes", l, float64(st.Bavail)*float64(st.Bsize))
	}
}

// /proc/mounts escapes space, tab, newline and backslash as octal.
func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// ---- Disks ----------------------------------------------------------------

// Partitions and RAM/loop devices, as node_exporter skips them.
var ignoredDisks = regexp.MustCompile(`^(z?ram|loop|fd|(h|s|v|xv)d[a-z]+|nvme\d+n\d+p|mmcblk\d+p)\d+$`)

func collectDisks(m *Metrics) {
	b, _ := os.ReadFile(procfs + "/diskstats")
	for _, line := range strings.Split(string(b), "\n") {
		fs := strings.Fields(line)
		if len(fs) < 14 {
			continue
		}
		dev := fs[2]
		if ignoredDisks.MatchString(dev) || strings.HasPrefix(dev, "loop") || strings.HasPrefix(dev, "ram") {
			continue
		}
		l := L("device", dev)
		m.Counter("node_disk_read_bytes_total", l, atof(fs[5])*512)
		m.Counter("node_disk_written_bytes_total", l, atof(fs[9])*512)
		m.Counter("node_disk_io_time_seconds_total", l, atof(fs[12])/1000)
		m.Counter("node_disk_reads_completed_total", l, atof(fs[3]))
		m.Counter("node_disk_writes_completed_total", l, atof(fs[7]))
		m.Counter("node_disk_read_time_seconds_total", l, atof(fs[6])/1000)
		m.Counter("node_disk_write_time_seconds_total", l, atof(fs[10])/1000)
		m.Gauge("node_disk_io_now", l, atof(fs[11]))

		blk := sysfs + "/block/" + dev
		m.Gauge("node_disk_info", L(
			"device", dev, "major", fs[0], "minor", fs[1],
			"model", readFile(blk+"/device/model"),
			"revision", readFile(blk+"/device/rev"),
			"rotational", readFile(blk+"/queue/rotational"),
		), 1)
	}
}

// ---- Network --------------------------------------------------------------

func collectNetdev(m *Metrics) {
	b, _ := os.ReadFile(procfs + "/net/dev")
	for _, line := range strings.Split(string(b), "\n") {
		dev, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		fs := strings.Fields(rest)
		if len(fs) < 16 {
			continue
		}
		l := L("device", strings.TrimSpace(dev))
		m.Counter("node_network_receive_bytes_total", l, atof(fs[0]))
		m.Counter("node_network_transmit_bytes_total", l, atof(fs[8]))
		m.Counter("node_network_receive_errs_total", l, atof(fs[2]))
		m.Counter("node_network_receive_drop_total", l, atof(fs[3]))
		m.Counter("node_network_transmit_errs_total", l, atof(fs[10]))
		m.Counter("node_network_transmit_drop_total", l, atof(fs[11]))
	}
}

// ---- System identity ------------------------------------------------------

func collectLoad(m *Metrics) {
	if fs := strings.Fields(readFile(procfs + "/loadavg")); len(fs) > 0 {
		m.Gauge("node_load1", nil, atof(fs[0]))
	}
}

func collectUname(m *Metrics) {
	var u unix.Utsname
	if unix.Uname(&u) != nil {
		return
	}
	s := func(a [65]byte) string { return unix.ByteSliceToString(a[:]) }
	m.Gauge("node_uname_info", L(
		"domainname", s(u.Domainname), "machine", s(u.Machine), "nodename", s(u.Nodename),
		"release", s(u.Release), "sysname", s(u.Sysname), "version", s(u.Version),
	), 1)
}

func osRelease() map[string]string {
	b, err := os.ReadFile("/etc/os-release")
	if err != nil {
		b, _ = os.ReadFile("/usr/lib/os-release")
	}
	kv := map[string]string{}
	for _, line := range strings.Split(string(b), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			if u, err := strconv.Unquote(v); err == nil {
				v = u
			}
			kv[k] = strings.Trim(v, `'`)
		}
	}
	return kv
}

func collectOSRelease(m *Metrics) {
	r := osRelease()
	m.Gauge("node_os_info", L(
		"id", r["ID"], "id_like", r["ID_LIKE"], "name", r["NAME"], "pretty_name", r["PRETTY_NAME"],
		"version", r["VERSION"], "version_codename", r["VERSION_CODENAME"], "version_id", r["VERSION_ID"],
	), 1)
}

// Serial numbers are deliberately absent: UniDash strips them anyway.
var dmiFields = []string{"bios_date", "bios_release", "bios_vendor", "bios_version", "board_name", "board_vendor",
	"board_version", "chassis_vendor", "chassis_version", "product_family", "product_name", "product_sku",
	"product_version", "system_vendor"}

func collectDMI(m *Metrics) {
	dir := sysfs + "/class/dmi/id/"
	if _, err := os.Stat(dir); err != nil {
		return
	}
	var l [][2]string
	for _, f := range dmiFields {
		l = append(l, [2]string{f, readFile(dir + f)})
	}
	m.Gauge("node_dmi_info", l, 1)
}

// ---- systemd --------------------------------------------------------------

// The units UniDash watches; the same list node_exporter was given.
var watchedUnits = []string{"unidash-agent", "ssh", "sshd", "cron", "crond", "docker", "containerd", "rsyslog", "systemd-journald"}

func collectSystemd(m *Metrics) {
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return
	}
	args := []string{"list-units", "--all", "--plain", "--no-legend", "--no-pager", "--type=service"}
	for _, u := range watchedUnits {
		args = append(args, u+".service")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", args...).Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		fs := strings.Fields(line)
		if len(fs) < 3 || fs[1] == "not-found" {
			continue
		}
		active := fs[2]
		for _, st := range []string{"active", "failed"} {
			v := 0.0
			if active == st {
				v = 1
			}
			m.Gauge("node_systemd_unit_state", L("name", fs[0], "state", st, "type", "service"), v)
		}
	}
}

// ---- Processes ------------------------------------------------------------

// Process CPU per name must never go down, or rate() reads a process exiting
// as a counter reset. Like process-exporter, the CPU of processes that have
// gone is carried in the group's total.
type procKey struct {
	pid   int
	start string
}

type procSample struct {
	group     string
	user, sys float64
}

var procState = struct {
	sync.Mutex
	last map[procKey]procSample
	gone map[string][2]float64
}{last: map[procKey]procSample{}, gone: map[string][2]float64{}}

func collectProcesses(m *Metrics) {
	ents, err := os.ReadDir(procfs)
	if err != nil {
		return
	}
	page := float64(os.Getpagesize())
	now := map[procKey]procSample{}
	rss := map[string]float64{}
	count := map[string]float64{}
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		b, err := os.ReadFile(procfs + "/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		// comm is in parentheses and may itself contain ") ".
		i, j := bytes.IndexByte(b, '('), bytes.LastIndexByte(b, ')')
		if i < 0 || j < i {
			continue
		}
		comm := string(b[i+1 : j])
		fs := strings.Fields(string(b[j+1:]))
		if len(fs) < 22 {
			continue
		}
		// After the comm: state=0 ... utime=11 stime=12 ... starttime=19 vsize=20 rss=21
		now[procKey{pid, fs[19]}] = procSample{comm, atof(fs[11]) / userHZ, atof(fs[12]) / userHZ}
		rss[comm] += atof(fs[21]) * page
		count[comm]++
	}

	procState.Lock()
	defer procState.Unlock()
	for k, s := range procState.last {
		if _, alive := now[k]; !alive {
			g := procState.gone[s.group]
			procState.gone[s.group] = [2]float64{g[0] + s.user, g[1] + s.sys}
		}
	}
	procState.last = now

	cpu := map[string][2]float64{}
	for g, v := range procState.gone {
		cpu[g] = v
	}
	for _, s := range now {
		c := cpu[s.group]
		cpu[s.group] = [2]float64{c[0] + s.user, c[1] + s.sys}
	}
	names := make([]string, 0, len(cpu))
	for g := range cpu {
		names = append(names, g)
	}
	sort.Strings(names)
	for _, g := range names {
		m.Counter("namedprocess_namegroup_cpu_seconds_total", L("groupname", g, "mode", "user"), cpu[g][0])
		m.Counter("namedprocess_namegroup_cpu_seconds_total", L("groupname", g, "mode", "system"), cpu[g][1])
		m.Gauge("namedprocess_namegroup_memory_bytes", L("groupname", g, "memtype", "resident"), rss[g])
		m.Gauge("namedprocess_namegroup_num_procs", L("groupname", g), count[g])
	}
}

// ---- Temperatures ---------------------------------------------------------

var nvmeNamespace = regexp.MustCompile(`^nvme\d+n\d+$`)

// IPMI is a Windows-only source here; Linux reads its sensors through hwmon.
func ipmiPresent() bool    { return false }
func collectIPMI(*Metrics) {}

func emitTemp(m *Metrics, kind, sensor, device string, c float64) {
	// Unplugged or unsupported sensors read 0 or absurd values.
	if c <= 0 || c >= 150 {
		return
	}
	c = float64(int(c*10+0.5)) / 10
	if device != "" {
		m.Gauge("unidash_temperature_celsius", L("kind", kind, "sensor", sensor, "device", device), c)
	} else {
		m.Gauge("unidash_temperature_celsius", L("kind", kind, "sensor", sensor), c)
	}
}

func collectTemperatures(m *Metrics) {
	chips, _ := filepath.Glob(sysfs + "/class/hwmon/hwmon*")
	// What there was to read, for the dashboard's empty Temperatures panel
	// (as the Windows agent says it): a VM or a container has no hwmon chip
	// with a temperature, and that is the answer, not a fault.
	sensors := 0
	for _, hw := range chips {
		if in, _ := filepath.Glob(hw + "/temp*_input"); len(in) > 0 {
			sensors++
		}
	}
	sources, note := "hwmon", fmt.Sprintf("%d hwmon chips with temperatures", sensors)
	if sensors == 0 {
		sources, note = "none", "the kernel exposes no temperature sensors (hwmon)"
	}
	m.Gauge("unidash_temperature_source_info", L("library", "native", "sources", sources, "note", note), 1)
	for _, hw := range chips {
		chip := readFile(hw + "/name")
		if chip == "" {
			continue
		}
		kind, device := "", ""
		switch chip {
		case "coretemp", "k10temp", "zenpower", "k8temp", "cpu_thermal", "soc_thermal", "cpu-thermal", "soc-thermal", "acpitz":
			kind = "cpu"
		case "amdgpu", "radeon", "nouveau", "i915", "xe":
			kind = "gpu"
		case "jc42", "spd5118":
			kind = "memory"
		case "nvme":
			kind = "ssd"
			nss, _ := filepath.Glob(hw + "/device/nvme*n*")
			for _, ns := range nss {
				if nvmeNamespace.MatchString(filepath.Base(ns)) {
					device = filepath.Base(ns)
					break
				}
			}
			if device == "" {
				if p, err := filepath.EvalSymlinks(hw + "/device"); err == nil {
					device = filepath.Base(p)
				}
			}
		case "drivetemp":
			kind = "ssd"
			if ents, _ := os.ReadDir(hw + "/device/block"); len(ents) > 0 {
				device = ents[0].Name()
				if readFile(sysfs+"/block/"+device+"/queue/rotational") == "1" {
					kind = "hdd"
				}
			}
		}
		inputs, _ := filepath.Glob(hw + "/temp*_input")
		for _, in := range inputs {
			n := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(in), "temp"), "_input")
			label := readFile(hw + "/temp" + n + "_label")
			k := kind
			if k == "" {
				// Laptop firmware reports memory through its own chip names.
				lo := strings.ToLower(label)
				if strings.Contains(lo, "gpu") || strings.Contains(lo, "vram") ||
					!(strings.Contains(lo, "dimm") || strings.Contains(lo, "memory") || strings.HasPrefix(lo, "ddr")) {
					continue
				}
				k = "memory"
			}
			if label == "" {
				label = chip
				if len(inputs) > 1 {
					label = chip + " " + n
				}
			}
			milli, err := strconv.ParseFloat(readFile(in), 64)
			if err == nil {
				emitTemp(m, k, label, device, milli/1000)
			}
		}
	}
	collectNvidiaSMI(m)
	m.Gauge("unidash_temperature_last_run_timestamp_seconds", nil, float64(time.Now().Unix()))
}

// ---- Package updates (slow) -----------------------------------------------

func collectSlow(m *Metrics) {
	now := float64(time.Now().Unix())
	reboot := 0.0
	if _, err := os.Stat("/var/run/reboot-required"); err == nil {
		reboot = 1
	} else if p, err := exec.LookPath("needs-restarting"); err == nil {
		if runQuiet(p, "-r") != nil {
			reboot = 1
		}
	}
	m.Gauge("node_reboot_required", nil, reboot)
	m.Gauge("updates_last_run_timestamp_seconds", nil, now)
	// The dashboard reads "last checked" from the textfile mtime.
	m.Gauge("node_textfile_mtime_seconds", L("file", "updates.prom"), now)
	m.Gauge("node_textfile_scrape_error", nil, 0)

	switch {
	case hasCmd("apt-get"):
		// Reads the existing cache; apt-daily.timer refreshes it, and running
		// `apt-get update` here would fight it for the lock.
		out, _ := runOutput("apt-get", "-s", "upgrade")
		total, sec := 0.0, 0.0
		for _, line := range strings.Split(out, "\n") {
			if !strings.HasPrefix(line, "Inst ") {
				continue
			}
			total++
			if strings.Contains(strings.ToLower(line), "security") {
				sec++
			}
			// Inst <pkg> [<old>] (<new> <origin> ...)
			fs := strings.Fields(line)
			if len(fs) >= 4 {
				m.Gauge("apt_package_upgrade_info", L("package", fs[1],
					"current_version", strings.Trim(fs[2], "[]"), "new_version", strings.Trim(fs[3], "()")), 1)
			}
		}
		m.Gauge("apt_upgrades_pending", nil, total)
		m.Gauge("apt_security_upgrades_pending", nil, sec)
		if t := lastAptInstall(); t > 0 {
			m.Gauge("updates_last_install_timestamp_seconds", nil, t)
		}
	case hasCmd("dnf") || hasCmd("yum"):
		pm := "dnf"
		if !hasCmd(pm) {
			pm = "yum"
		}
		// check-update exits 100 when updates exist; not a failure.
		out, _ := runOutput(pm, "-q", "check-update")
		total := 0.0
		for _, line := range strings.Split(out, "\n") {
			fs := strings.Fields(line)
			if len(fs) >= 3 && isAlnum(line[0]) {
				total++
				m.Gauge("yum_package_upgrade_info", L("package", fs[0], "new_version", fs[1], "repo", fs[2]), 1)
			}
		}
		secOut, _ := runOutput(pm, "-q", "updateinfo", "list", "security", "--available")
		sec := 0.0
		for _, line := range strings.Split(secOut, "\n") {
			if line != "" && isAlnum(line[0]) {
				sec++
			}
		}
		m.Gauge("yum_upgrades_pending", nil, total)
		m.Gauge("yum_security_upgrades_pending", nil, sec)
		out, _ = runOutput("rpm", "-qa", "--qf", "%{INSTALLTIME}\n")
		best := 0.0
		for _, f := range strings.Fields(out) {
			best = max(best, atof(f))
		}
		if best > 0 {
			m.Gauge("updates_last_install_timestamp_seconds", nil, best)
		}
	}
}

func lastAptInstall() float64 {
	var last string
	for _, p := range []string{"/var/log/apt/history.log", "/var/log/apt/history.log.1"} {
		b, _ := os.ReadFile(p)
		for _, line := range strings.Split(string(b), "\n") {
			if v, ok := strings.CutPrefix(line, "Start-Date:"); ok {
				v = strings.TrimSpace(v)
				if v > last {
					last = v
				}
			}
		}
	}
	// Start-Date: 2026-10-21  09:14:02 (local time)
	t, err := time.ParseInLocation("2006-01-02  15:04:05", last, time.Local)
	if err != nil {
		return 0
	}
	return float64(t.Unix())
}

func isAlnum(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// ---- Identity for the announcement -----------------------------------------

var placeholderSerial = regexp.MustCompile(`(?i)^(none|to be filled by o\.e\.m\.|default string|system serial number|0+)?$`)

func hostSerial() string {
	for _, p := range []string{sysfs + "/class/dmi/id/product_serial", sysfs + "/class/dmi/id/board_serial", "/etc/machine-id"} {
		if s := readFile(p); !placeholderSerial.MatchString(s) {
			return s
		}
	}
	return ""
}

func hostName() string {
	h, _ := os.Hostname()
	h, _, _ = strings.Cut(h, ".")
	return h
}

// platform reports "wsl" and the Windows host's BIOS serial under WSL, so
// UniDash can file the distro under its host.
func platform() (string, string) {
	if os.Getenv("WSL_DISTRO_NAME") == "" && !strings.Contains(strings.ToLower(readFile(procfs+"/version")), "microsoft") {
		return "", ""
	}
	out, _ := runOutput("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_BIOS).SerialNumber")
	s := strings.TrimSpace(out)
	if placeholderSerial.MatchString(s) || len(s) > 128 {
		s = ""
	}
	return "wsl", s
}
