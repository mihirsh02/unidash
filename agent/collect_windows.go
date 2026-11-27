package main

import (
	"encoding/binary"
	"fmt"
	"math/bits"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	defaultPort       = 9182
	defaultConfigPath = `C:\ProgramData\UniDash\agent.json`
	defaultStateDir   = `C:\ProgramData\UniDash\state`
	osName            = "windows"
	slowInterval      = 3 * time.Hour
)

var (
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	iphlpapi = windows.NewLazySystemDLL("iphlpapi.dll")
	pdh      = windows.NewLazySystemDLL("pdh.dll")

	procGetLogicalProcessorInformation = kernel32.NewProc("GetLogicalProcessorInformation")
	procGetSystemFirmwareTable         = kernel32.NewProc("GetSystemFirmwareTable")
	procGetIfEntry2                    = iphlpapi.NewProc("GetIfEntry2")
	procGlobalMemoryStatusEx           = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetTickCount64                 = kernel32.NewProc("GetTickCount64")
)

func collectHost(m *Metrics) {
	collectCPU(m)
	collectMemory(m)
	collectLogicalDisks(m)
	collectNet(m)
	collectSystem(m)
	collectOS(m)
	collectPagefile(m)
	collectServices(m)
	collectProcesses(m)
	collectPhysicalDisks(m)
	collectTemperatures(m)
	collectMSSQL(m)
	m.Gauge("windows_exporter_build_info", L("version", version), 1)
}

func utf16At(p *uint16) string { return windows.UTF16PtrToString(p) }

// ---- CPU ------------------------------------------------------------------

type processorPerf struct {
	Idle, Kernel, User, Dpc, Interrupt int64
	InterruptCount                     uint32
	_                                  uint32
}

const hundredNS = 1e7

func collectCPU(m *Metrics) {
	n := runtime.NumCPU()
	buf := make([]processorPerf, n)
	var ret uint32
	err := windows.NtQuerySystemInformation(8 /* SystemProcessorPerformanceInformation */, unsafe.Pointer(&buf[0]),
		uint32(len(buf))*uint32(unsafe.Sizeof(buf[0])), &ret)
	if err == nil {
		for i := range int(ret / uint32(unsafe.Sizeof(buf[0]))) {
			p := buf[i]
			core := "0," + strconv.Itoa(i)
			// Kernel time includes idle, DPC and interrupt time.
			priv := max(p.Kernel-p.Idle-p.Dpc-p.Interrupt, 0)
			for _, x := range []struct {
				mode string
				v    int64
			}{{"idle", p.Idle}, {"user", p.User}, {"privileged", priv}, {"dpc", p.Dpc}, {"interrupt", p.Interrupt}} {
				m.Counter("windows_cpu_time_total", L("core", core, "mode", x.mode), float64(x.v)/hundredNS)
			}
		}
	}

	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE)
	if err == nil {
		name, _, _ := k.GetStringValue("ProcessorNameString")
		desc, _, _ := k.GetStringValue("Identifier")
		k.Close()
		// The WMI architecture code; we ship a native build per architecture.
		arch := map[string]string{"386": "0", "arm": "5", "amd64": "9", "arm64": "12"}[runtime.GOARCH]
		m.Gauge("windows_cpu_info", L("architecture", arch,
			"description", desc, "device_id", "CPU0", "name", strings.TrimSpace(name)), 1)
	}
	cores, logical := cpuTopology()
	if cores > 0 {
		m.Gauge("windows_cpu_info_core", L("device_id", "CPU0"), float64(cores))
		m.Gauge("windows_cpu_info_logical_processor", L("device_id", "CPU0"), float64(logical))
	}
}

type logicalProcInfo struct {
	Mask uintptr
	Rel  uint32
	_    [2]uint64
}

var cpuTopologyOnce = sync.OnceValues(func() (int, int) {
	var size uint32
	procGetLogicalProcessorInformation.Call(0, uintptr(unsafe.Pointer(&size)))
	if size == 0 {
		return 0, 0
	}
	buf := make([]logicalProcInfo, int(size)/int(unsafe.Sizeof(logicalProcInfo{}))+1)
	if r, _, _ := procGetLogicalProcessorInformation.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size))); r == 0 {
		return 0, 0
	}
	cores, logical := 0, 0
	for _, e := range buf[:int(size)/int(unsafe.Sizeof(logicalProcInfo{}))] {
		if e.Rel == 0 { // RelationProcessorCore
			cores++
			logical += bits.OnesCount64(uint64(e.Mask))
		}
	}
	return cores, logical
})

func cpuTopology() (int, int) { return cpuTopologyOnce() }

// ---- Memory ---------------------------------------------------------------

type memoryStatusEx struct {
	Length, MemoryLoad                          uint32
	TotalPhys, AvailPhys                        uint64
	TotalPageFile, AvailPageFile                uint64
	TotalVirtual, AvailVirtual, AvailExtVirtual uint64
}

func collectMemory(m *Metrics) {
	var ms memoryStatusEx
	ms.Length = uint32(unsafe.Sizeof(ms))
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms))); r != 0 {
		m.Gauge("windows_memory_available_bytes", nil, float64(ms.AvailPhys))
		m.Gauge("windows_memory_physical_total_bytes", nil, float64(ms.TotalPhys))
	}
}

// ---- Logical disks --------------------------------------------------------

type diskPerformance struct {
	BytesRead, BytesWritten, ReadTime, WriteTime, IdleTime int64
	ReadCount, WriteCount, QueueDepth, SplitCount          uint32
	QueryTime                                              int64
	StorageDeviceNumber                                    uint32
	StorageManagerName                                     [8]uint16
}

type volumeDiskExtents struct {
	N          uint32
	_          uint32
	DiskNumber uint32
	_          uint32
	Start, Len int64
}

const (
	ioctlDiskPerformance      = 0x70020
	ioctlVolumeGetDiskExtents = 0x560000
	ioctlStorageQueryProperty = 0x2D1400
	fileShareReadWrite        = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
)

func openDevice(path string) (windows.Handle, error) {
	p, _ := windows.UTF16PtrFromString(path)
	return windows.CreateFile(p, 0, fileShareReadWrite, nil, windows.OPEN_EXISTING, 0, 0)
}

func ioctl(h windows.Handle, code uint32, in []byte, out unsafe.Pointer, outLen uint32) bool {
	var ret uint32
	var inp *byte
	if len(in) > 0 {
		inp = &in[0]
	}
	return windows.DeviceIoControl(h, code, inp, uint32(len(in)), (*byte)(out), outLen, &ret, nil) == nil
}

// Read/write seconds over reads/writes is the average latency; queue is the
// number of requests in flight right now.
func diskPerfMetrics(m *Metrics, prefix string, l [][2]string, p *diskPerformance) {
	m.Counter(prefix+"read_bytes_total", l, float64(p.BytesRead))
	m.Counter(prefix+"write_bytes_total", l, float64(p.BytesWritten))
	m.Counter(prefix+"reads_total", l, float64(p.ReadCount))
	m.Counter(prefix+"writes_total", l, float64(p.WriteCount))
	m.Counter(prefix+"read_seconds_total", l, float64(p.ReadTime)/hundredNS)
	m.Counter(prefix+"write_seconds_total", l, float64(p.WriteTime)/hundredNS)
	m.Counter(prefix+"idle_seconds_total", l, float64(p.IdleTime)/hundredNS)
	m.Gauge(prefix+"requests_queued", l, float64(p.QueueDepth))
}

func collectLogicalDisks(m *Metrics) {
	buf := make([]uint16, 256)
	n, err := windows.GetLogicalDriveStrings(uint32(len(buf)), &buf[0])
	if err != nil {
		return
	}
	for _, root := range strings.Split(windows.UTF16ToString(buf[:n]), "\x00") {
		if root == "" {
			continue
		}
		rp, _ := windows.UTF16PtrFromString(root)
		if windows.GetDriveType(rp) != windows.DRIVE_FIXED {
			continue
		}
		vol := strings.TrimSuffix(root, `\`) // "C:"
		l := L("volume", vol)
		var free, total, totalFree uint64
		if windows.GetDiskFreeSpaceEx(rp, &free, &total, &totalFree) == nil {
			m.Gauge("windows_logical_disk_size_bytes", l, float64(total))
			m.Gauge("windows_logical_disk_free_bytes", l, float64(totalFree))
		}

		name := make([]uint16, 261)
		fs := make([]uint16, 261)
		_ = windows.GetVolumeInformation(rp, &name[0], uint32(len(name)), nil, nil, nil, &fs[0], uint32(len(fs)))
		disk := ""
		if h, err := openDevice(`\\.\` + vol); err == nil {
			var perf diskPerformance
			if ioctl(h, ioctlDiskPerformance, nil, unsafe.Pointer(&perf), uint32(unsafe.Sizeof(perf))) {
				diskPerfMetrics(m, "windows_logical_disk_", l, &perf)
			}
			var ext volumeDiskExtents
			if ioctl(h, ioctlVolumeGetDiskExtents, nil, unsafe.Pointer(&ext), uint32(unsafe.Sizeof(ext))) && ext.N > 0 {
				disk = strconv.Itoa(int(ext.DiskNumber))
			}
			windows.CloseHandle(h)
		}
		m.Gauge("windows_logical_disk_info", L("volume", vol, "disk", disk,
			"filesystem", windows.UTF16ToString(fs), "volume_name", windows.UTF16ToString(name)), 1)
	}
}

// ---- Network --------------------------------------------------------------

// MIB_IF_ROW2, up to the octet counters; the rest is padding we never read.
type mibIfRow2 struct {
	Luid                 uint64
	Index                uint32
	Guid                 windows.GUID
	Alias                [257]uint16
	Description          [257]uint16
	PhysAddrLen          uint32
	PhysAddr             [32]byte
	PermPhysAddr         [32]byte
	Mtu, Type            uint32
	TunnelType           uint32
	MediaType            uint32
	PhysicalMediumType   uint32
	AccessType           uint32
	DirectionType        uint32
	Flags                uint8
	OperStatus           uint32
	AdminStatus          uint32
	MediaConnectState    uint32
	NetworkGuid          windows.GUID
	ConnectionType       uint32
	TxSpeed, RxSpeed     uint64
	InOctets             uint64
	InUcastPkts          uint64
	InNUcastPkts         uint64
	InDiscards, InErrors uint64
	InUnknownProtos      uint64
	InUcastOctets        uint64
	InMulticastOctets    uint64
	InBroadcastOctets    uint64
	OutOctets            uint64
	OutUcastPkts         uint64
	OutNUcastPkts        uint64
	OutDiscards          uint64
	OutErrors            uint64
	OutUcastOctets       uint64
	OutMulticastOctets   uint64
	OutBroadcastOctets   uint64
	OutQLen              uint64
	_                    [256]byte
}

// The perf-counter instance name windows_exporter labels NICs with:
// "Intel(R) Wi-Fi 6 AX201 160MHz" -> "Intel[R] Wi-Fi 6 AX201 160MHz".
var nicName = strings.NewReplacer("(", "[", ")", "]", "#", "_", "/", "_", `\`, "_")

func adapters() []*windows.IpAdapterAddresses {
	size := uint32(16 << 10)
	for range 3 {
		buf := make([]byte, size)
		aa := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0]))
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, windows.GAA_FLAG_INCLUDE_GATEWAYS|windows.GAA_FLAG_SKIP_DNS_SERVER|windows.GAA_FLAG_SKIP_MULTICAST, 0, aa, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW {
			continue
		}
		if err != nil {
			return nil
		}
		var out []*windows.IpAdapterAddresses
		for a := aa; a != nil; a = a.Next {
			out = append(out, a)
		}
		return out
	}
	return nil
}

func collectNet(m *Metrics) {
	for _, a := range adapters() {
		if a.OperStatus != windows.IfOperStatusUp || a.IfType == windows.IF_TYPE_SOFTWARE_LOOPBACK || a.IfType == windows.IF_TYPE_TUNNEL {
			continue
		}
		var row mibIfRow2
		row.Index = a.IfIndex
		if r, _, _ := procGetIfEntry2.Call(uintptr(unsafe.Pointer(&row))); r != 0 {
			continue
		}
		nic := nicName.Replace(utf16At(a.Description))
		m.Counter("windows_net_bytes_received_total", L("nic", nic), float64(row.InOctets))
		m.Counter("windows_net_bytes_sent_total", L("nic", nic), float64(row.OutOctets))
		m.Counter("windows_net_packets_received_errors_total", L("nic", nic), float64(row.InErrors))
		m.Counter("windows_net_packets_received_discarded_total", L("nic", nic), float64(row.InDiscards))
		m.Counter("windows_net_packets_outbound_errors_total", L("nic", nic), float64(row.OutErrors))
		m.Counter("windows_net_packets_outbound_discarded_total", L("nic", nic), float64(row.OutDiscards))
	}
}

func hasDefaultRoute(_ string, index int) bool {
	for _, a := range adapters() {
		if int(a.IfIndex) != index {
			continue
		}
		for g := a.FirstGatewayAddress; g != nil; g = g.Next {
			if ip := g.Address.IP(); ip != nil && ip.To4() != nil && !ip.IsUnspecified() {
				return true
			}
		}
	}
	return false
}

// ---- System, OS, identity -------------------------------------------------

func collectSystem(m *Metrics) {
	ms, _, _ := procGetTickCount64.Call()
	boot := time.Now().Add(-time.Duration(ms) * time.Millisecond)
	m.Gauge("windows_system_boot_time_timestamp", nil, float64(boot.Unix()))
	if q, ok := pdhValue(`\System\Processor Queue Length`); ok {
		m.Gauge("windows_system_processor_queue_length", nil, q)
	}
}

func regString(path, name string) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	if s, _, err := k.GetStringValue(name); err == nil {
		return strings.TrimSpace(s)
	}
	if n, _, err := k.GetIntegerValue(name); err == nil {
		return strconv.FormatUint(n, 10)
	}
	return ""
}

func collectOS(m *Metrics) {
	const cv = `SOFTWARE\Microsoft\Windows NT\CurrentVersion`
	product := regString(cv, "ProductName")
	major, minor := regString(cv, "CurrentMajorVersionNumber"), regString(cv, "CurrentMinorVersionNumber")
	build, ubr := regString(cv, "CurrentBuildNumber"), regString(cv, "UBR")
	// The registry still says "Windows 10" on Windows 11.
	if b, _ := strconv.Atoi(build); b >= 22000 {
		product = strings.Replace(product, "Windows 10", "Windows 11", 1)
	}
	m.Gauge("windows_os_info", L("product", product, "version", major+"."+minor+"."+build,
		"major_version", major, "minor_version", minor, "build_number", build, "revision", ubr), 1)

	host, _ := computerName(windows.ComputerNameDnsHostname)
	domain, _ := computerName(windows.ComputerNameDnsDomain)
	fqdn := host
	if domain != "" {
		fqdn += "." + domain
	}
	m.Gauge("windows_os_hostname", L("hostname", host, "domain", domain, "fqdn", fqdn), 1)

	const bios = `HARDWARE\DESCRIPTION\System\BIOS`
	m.Gauge("unidash_machine_info", L("manufacturer", regString(bios, "SystemManufacturer"), "model", regString(bios, "SystemProductName")), 1)
}

func computerName(f uint32) (string, error) {
	n := uint32(256)
	buf := make([]uint16, n)
	if err := windows.GetComputerNameEx(f, &buf[0], &n); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buf[:n]), nil
}

func hostName() string {
	h, _ := computerName(windows.ComputerNameDnsHostname)
	return strings.ToLower(h)
}

func platform() (string, string) { return "", "" }

var placeholderSerial = regexp.MustCompile(`(?i)^(none|to be filled by o\.e\.m\.|default string|system serial number|0+)?$`)

// hostSerial reads the SMBIOS System Information (type 1) serial straight
// from the firmware table, falling back to its UUID as Windows does.
func hostSerial() string {
	const rsmb = 'R'<<24 | 'S'<<16 | 'M'<<8 | 'B'
	n, _, _ := procGetSystemFirmwareTable.Call(rsmb, 0, 0, 0)
	if n == 0 {
		return ""
	}
	buf := make([]byte, n)
	procGetSystemFirmwareTable.Call(rsmb, 0, uintptr(unsafe.Pointer(&buf[0])), n)
	serial, uuid := smbiosSystemSerial(buf[8:]) // skip RawSMBIOSData header
	if !placeholderSerial.MatchString(serial) {
		return serial
	}
	return uuid
}

func smbiosSystemSerial(t []byte) (serial, uuid string) {
	for len(t) >= 4 {
		typ, ln := t[0], int(t[1])
		if ln < 4 || ln > len(t) {
			return
		}
		// Strings follow the formatted area, ending in a double NUL.
		end := ln
		for end+1 < len(t) && !(t[end] == 0 && t[end+1] == 0) {
			end++
		}
		strs := strings.Split(string(t[ln:end]), "\x00")
		if typ == 1 && ln >= 0x19 {
			if i := int(t[7]); i > 0 && i <= len(strs) {
				serial = strings.TrimSpace(strs[i-1])
			}
			u := t[8:24]
			if !allBytes(u, 0) && !allBytes(u, 0xff) {
				uuid = fmt.Sprintf("%08X-%04X-%04X-%X-%X", binary.LittleEndian.Uint32(u), binary.LittleEndian.Uint16(u[4:]),
					binary.LittleEndian.Uint16(u[6:]), u[8:10], u[10:16])
			}
			return
		}
		if typ == 127 {
			return
		}
		t = t[min(end+2, len(t)):]
	}
	return
}

func allBytes(b []byte, v byte) bool {
	for _, c := range b {
		if c != v {
			return false
		}
	}
	return true
}

// ---- Page file ------------------------------------------------------------

type pagefileInfo struct {
	Next, Total, InUse, Peak uint32
	Name                     windows.NTUnicodeString
}

func collectPagefile(m *Metrics) {
	buf := make([]byte, 4096)
	var ret uint32
	if windows.NtQuerySystemInformation(18 /* SystemPageFileInformation */, unsafe.Pointer(&buf[0]), uint32(len(buf)), &ret) != nil || ret == 0 {
		return
	}
	page := float64(os.Getpagesize())
	for off := uint32(0); ; {
		p := (*pagefileInfo)(unsafe.Pointer(&buf[off]))
		name := strings.TrimPrefix(p.Name.String(), `\??\`)
		m.Gauge("windows_pagefile_limit_bytes", L("file", name), float64(p.Total)*page)
		m.Gauge("windows_pagefile_free_bytes", L("file", name), float64(p.Total-p.InUse)*page)
		if p.Next == 0 {
			break
		}
		off += p.Next
	}
}

// ---- Services -------------------------------------------------------------

var startModes = struct {
	sync.Mutex
	at   time.Time
	auto map[string]bool
}{}

func collectServices(m *Metrics) {
	scm, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_ENUMERATE_SERVICE)
	if err != nil {
		return
	}
	defer windows.CloseServiceHandle(scm)
	var need, count, resume uint32
	windows.EnumServicesStatusEx(scm, windows.SC_ENUM_PROCESS_INFO, windows.SERVICE_WIN32, windows.SERVICE_STATE_ALL, nil, 0, &need, &count, &resume, nil)
	if need == 0 {
		return
	}
	buf := make([]byte, need)
	resume = 0
	if windows.EnumServicesStatusEx(scm, windows.SC_ENUM_PROCESS_INFO, windows.SERVICE_WIN32, windows.SERVICE_STATE_ALL,
		&buf[0], need, &need, &count, &resume, nil) != nil {
		return
	}
	svcs := unsafe.Slice((*windows.ENUM_SERVICE_STATUS_PROCESS)(unsafe.Pointer(&buf[0])), count)

	// Start modes change rarely and cost one call per service: refresh hourly.
	startModes.Lock()
	defer startModes.Unlock()
	if time.Since(startModes.at) > time.Hour {
		startModes.auto = map[string]bool{}
		for _, s := range svcs {
			name := utf16At(s.ServiceName)
			startModes.auto[name] = serviceIsAuto(scm, s.ServiceName)
		}
		startModes.at = time.Now()
	}

	for _, s := range svcs {
		name, display := utf16At(s.ServiceName), utf16At(s.DisplayName)
		running := 0.0
		if s.ServiceStatusProcess.CurrentState == windows.SERVICE_RUNNING {
			running = 1
			if pid := s.ServiceStatusProcess.ProcessId; pid != 0 {
				m.Gauge("windows_service_process", L("name", name, "process_id", strconv.Itoa(int(pid))), 1)
			}
		}
		m.Gauge("windows_service_state", L("name", name, "display_name", display, "state", "running"), running)
		auto := 0.0
		if startModes.auto[name] {
			auto = 1
		}
		m.Gauge("windows_service_start_mode", L("name", name, "start_mode", "auto"), auto)
	}
}

func serviceIsAuto(scm windows.Handle, name *uint16) bool {
	h, err := windows.OpenService(scm, name, windows.SERVICE_QUERY_CONFIG)
	if err != nil {
		return false
	}
	defer windows.CloseServiceHandle(h)
	var need uint32
	windows.QueryServiceConfig(h, nil, 0, &need)
	if need == 0 {
		return false
	}
	buf := make([]byte, need)
	cfg := (*windows.QUERY_SERVICE_CONFIG)(unsafe.Pointer(&buf[0]))
	if windows.QueryServiceConfig(h, cfg, need, &need) != nil {
		return false
	}
	return cfg.StartType == windows.SERVICE_AUTO_START
}

// ---- Processes ------------------------------------------------------------

// SYSTEM_PROCESS_INFORMATION (64-bit layout; Windows builds are amd64/arm64),
// up to the working set. One call lists every process, protected ones too,
// without opening a handle to each.
type sysProcInfo struct {
	Next, Threads                            uint32
	WorkingSetPrivate                        int64
	HardFaults, ThreadsHigh                  uint32
	CycleTime, CreateTime, UserTime, KrnTime int64
	NameLen, NameMax                         uint16
	_                                        uint32
	Name                                     *uint16
	BasePriority                             int32
	_                                        uint32
	PID, ParentPID                           uintptr
	Handles, Session                         uint32
	Key, PeakVirtual, Virtual                uintptr
	PageFaults                               uint32
	_                                        uint32
	PeakWorkingSet, WorkingSet               uintptr
}

var (
	procBufMu sync.Mutex
	procBuf   = make([]byte, 512<<10) // grown on demand, reused across scrapes
)

func collectProcesses(m *Metrics) {
	procBufMu.Lock()
	defer procBufMu.Unlock()
	for {
		err := windows.NtQuerySystemInformation(5 /* SystemProcessInformation */, unsafe.Pointer(&procBuf[0]), uint32(len(procBuf)), nil)
		if err == nil {
			break
		}
		if err != windows.STATUS_INFO_LENGTH_MISMATCH || len(procBuf) >= 64<<20 {
			return
		}
		procBuf = make([]byte, len(procBuf)*2)
	}
	for off := 0; ; {
		p := (*sysProcInfo)(unsafe.Pointer(&procBuf[off]))
		if p.PID != 0 && p.Name != nil {
			name := strings.TrimSuffix(windows.UTF16ToString(unsafe.Slice(p.Name, p.NameLen/2)), ".exe")
			pid := strconv.Itoa(int(p.PID))
			m.Counter("windows_process_cpu_time_total", L("process", name, "process_id", pid, "mode", "user"), float64(p.UserTime)/hundredNS)
			m.Counter("windows_process_cpu_time_total", L("process", name, "process_id", pid, "mode", "privileged"), float64(p.KrnTime)/hundredNS)
			m.Gauge("windows_process_working_set_bytes", L("process", name, "process_id", pid), float64(p.WorkingSet))
		}
		if p.Next == 0 {
			return
		}
		off += int(p.Next)
	}
}

// ---- Physical disks and their temperatures --------------------------------

type storagePropertyQuery struct {
	PropertyID, QueryType uint32
	_                     [4]byte
}

func queryProperty(h windows.Handle, id uint32, out []byte) bool {
	q := storagePropertyQuery{PropertyID: id}
	in := unsafe.Slice((*byte)(unsafe.Pointer(&q)), unsafe.Sizeof(q))
	return ioctl(h, ioctlStorageQueryProperty, in, unsafe.Pointer(&out[0]), uint32(len(out)))
}

func cstrAt(b []byte, off uint32) string {
	if off == 0 || int(off) >= len(b) {
		return ""
	}
	s := b[off:]
	if i := strings.IndexByte(string(s), 0); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(string(s))
}

func collectPhysicalDisks(m *Metrics) {
	tempSources.reset()
	for n := range 32 {
		h, err := openDevice(`\\.\PhysicalDrive` + strconv.Itoa(n))
		if err != nil {
			continue
		}
		disk := strconv.Itoa(n)
		desc := make([]byte, 1024)
		model := ""
		if queryProperty(h, 0 /* StorageDeviceProperty */, desc) {
			// STORAGE_DEVICE_DESCRIPTOR: VendorIdOffset @12, ProductIdOffset @16
			vendor := cstrAt(desc, binary.LittleEndian.Uint32(desc[12:]))
			product := cstrAt(desc, binary.LittleEndian.Uint32(desc[16:]))
			model = strings.TrimSpace(strings.TrimSpace(vendor) + " " + product)
		}
		media := "Unspecified"
		seek := make([]byte, 12)
		if queryProperty(h, 7 /* StorageDeviceSeekPenaltyProperty */, seek) {
			media = "SSD"
			if seek[8] != 0 {
				media = "HDD"
			}
		}
		m.Gauge("unidash_physical_disk_info", L("disk", disk, "media_type", media, "model", model), 1)
		var perf diskPerformance
		if ioctl(h, ioctlDiskPerformance, nil, unsafe.Pointer(&perf), uint32(unsafe.Sizeof(perf))) {
			diskPerfMetrics(m, "windows_physical_disk_", L("disk", disk), &perf)
		}

		if c, how, ok := cachedDiskTemp(n); ok {
			kind := "ssd"
			if media == "HDD" {
				kind = "hdd"
			}
			if model == "" {
				model = "Disk " + disk
			}
			emitTemp(m, kind, model, disk, c)
			tempSources.add(how)
		}
		windows.CloseHandle(h)
	}
}

func emitTemp(m *Metrics, kind, sensor, device string, c float64) {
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
	// ACPI thermal zones, in Kelvin.
	for name, k := range pdhArray(`\Thermal Zone Information(*)\Temperature`) {
		if k > 0 {
			m.Gauge("windows_thermalzone_temperature_celsius", L("name", name), k-273.15)
			tempSources.add("acpi")
		}
	}
	collectCPUTemperature(m)
	collectNvidiaSMI(m)
	m.Gauge("unidash_temperature_last_run_timestamp_seconds", nil, float64(time.Now().Unix()))
}
