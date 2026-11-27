package main

import (
	"context"
	"embed"
	"fmt"
	"log"
	"math"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc/mgr"
)

// CPU temperature on Windows has no driver-free source, so two are used:
//
//   - PawnIO, a signed driver (namazso, LGPL - see pawnio/COPYING) with its
//     IntelMSR / AMDFamily17 modules. All three ship inside this exe; the
//     agent installs the driver silently the first time it finds it missing,
//     so a setup wizard, a bare exe and a self-update all end up with it.
//   - IPMI, on servers with a BMC, through Windows' own IPMI driver.

//go:embed pawnio/PawnIO_setup.exe pawnio/IntelMSR.bin pawnio/AMDFamily17.bin
var pawnioFiles embed.FS

// PawnIO's installer creates a device node, and Windows loads the driver for it.
func pawnioDevice() (windows.Handle, error) {
	path, _ := windows.UTF16PtrFromString(`\\?\GLOBALROOT\Device\PawnIO`)
	return windows.CreateFile(path, windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, 0, 0)
}

// installPawnIO runs the embedded PawnIO setup silently. Needs admin, which
// the service has; run by hand without it, this fails and is logged.
func installPawnIO() {
	f, err := os.CreateTemp("", "PawnIO_setup-*.exe")
	if err != nil {
		log.Printf("pawnio: %v", err)
		return
	}
	defer os.Remove(f.Name())
	setup, _ := pawnioFiles.ReadFile("pawnio/PawnIO_setup.exe")
	_, err = f.Write(setup)
	f.Close()
	if err != nil {
		log.Printf("pawnio: %v", err)
		return
	}
	// Bounded: a setup held up by a prompt Windows never shows a service
	// (HVCI, Smart App Control) is killed rather than waited on for ever.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if out, err := exec.CommandContext(ctx, f.Name(), "-install", "-silent").CombinedOutput(); err != nil {
		log.Printf("pawnio: install: %v %s", err, out)
		return
	}
	log.Printf("pawnio: driver installed")
}

func collectCPUTemperature(m *Metrics) {
	if p := pawnioOpen(); p.h != 0 {
		if c, ok := p.packageTemp(); ok {
			emitTemp(m, "cpu", p.sensor, "", c)
			tempSources.add("pawnio")
		}
		if !p.amd {
			for i, mask := range physicalCores() {
				if c, ok := p.coreTemp(mask); ok {
					emitTemp(m, "cpu", fmt.Sprintf("Core %d", i), "", c)
				}
			}
		}
	}
	// What actually answered this scrape, and why the rest could not: UniDash
	// shows it where the Temperatures panel would otherwise be empty.
	ipmi := "ipmi: no BMC driver"
	if ipmiPresent() {
		ipmi = "ipmi: BMC driver running"
	}
	used := tempSources.list()
	if used == "" {
		used = "none"
	}
	m.Gauge("unidash_temperature_source_info", L("library", "native", "sources", used, "note", ipmi), 1)
}

// tempSources is which routes gave a reading in the current scrape.
var tempSources sourceSet

type sourceSet struct {
	mu   sync.Mutex
	seen []string
}

func (s *sourceSet) reset() { s.mu.Lock(); s.seen = nil; s.mu.Unlock() }

func (s *sourceSet) add(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range s.seen {
		if x == name {
			return
		}
	}
	s.seen = append(s.seen, name)
}

func (s *sourceSet) list() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Join(s.seen, ",")
}

// ---- PawnIO ---------------------------------------------------------------

const (
	ioctlPioLoadBinary = 41394<<16 | 0x821<<2 // CTL_CODE(41394, 0x821, METHOD_BUFFERED, FILE_ANY_ACCESS)
	ioctlPioExecuteFn  = 41394<<16 | 0x841<<2
)

type pawnio struct {
	mu             sync.Mutex
	h              windows.Handle
	module, sensor string
	amd            bool
	tjMax          float64
}

// pawnioOpen is the opened driver, kept once it opens: loading a module costs
// a signature check in the driver. Until then it is tried again at most every
// five minutes - never blocking a scrape: a missing driver is installed in the
// background (installPawnIOOnce), and a later try finds it.
var (
	pawnioMu   sync.Mutex
	pawnioOK   *pawnio
	pawnioLast time.Time
	pawnioNone = &pawnio{}
)

func pawnioOpen() *pawnio {
	pawnioMu.Lock()
	defer pawnioMu.Unlock()
	if pawnioOK != nil {
		return pawnioOK
	}
	if time.Since(pawnioLast) < 5*time.Minute {
		return pawnioNone
	}
	pawnioLast = time.Now()
	if p := pawnioTry(); p.h != 0 {
		pawnioOK = p
		return p
	}
	return pawnioNone
}

var installPawnIOOnce sync.Once

func pawnioTry() *pawnio {
	p := &pawnio{}
	vendor := regString(`HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "VendorIdentifier")
	family := cpuFamily()
	switch {
	case vendor == "GenuineIntel":
		p.module, p.sensor = "IntelMSR", "CPU Package"
	case vendor == "AuthenticAMD" && family >= 0x17 && family <= 0x1A:
		p.module, p.sensor, p.amd = "AMDFamily17", "CPU Tctl", true
	default:
		return p
	}
	blob, _ := pawnioFiles.ReadFile("pawnio/" + p.module + ".bin")
	h, err := pawnioDevice()
	if err != nil {
		// Once per service start, off the scrape: the next try finds it.
		installPawnIOOnce.Do(func() { go installPawnIO() })
		return p
	}
	var n uint32
	if err := windows.DeviceIoControl(h, ioctlPioLoadBinary, &blob[0], uint32(len(blob)), nil, 0, &n, nil); err != nil {
		log.Printf("pawnio: load %s: %v", p.module, err)
		windows.CloseHandle(h)
		return p
	}
	p.h = h
	p.tjMax = 100
	if !p.amd {
		if v, ok := p.exec("ioctl_read_msr", 0x1A2); ok && (v>>16)&0xFF != 0 { // IA32_TEMPERATURE_TARGET
			p.tjMax = float64((v >> 16) & 0xFF)
		}
	}
	return p
}

// exec runs one module function with one argument and one result.
func (p *pawnio) exec(fn string, arg uint64) (uint64, bool) {
	var in [32 + 8]byte
	copy(in[:31], fn)
	*(*uint64)(unsafe.Pointer(&in[32])) = arg
	var out uint64
	var n uint32
	p.mu.Lock()
	defer p.mu.Unlock()
	err := windows.DeviceIoControl(p.h, ioctlPioExecuteFn, &in[0], uint32(len(in)), (*byte)(unsafe.Pointer(&out)), 8, &n, nil)
	return out, err == nil && n == 8
}

func (p *pawnio) packageTemp() (float64, bool) {
	if p.amd {
		// SMN THM_TCON_CUR_TMP: bits 31:21 in 1/8 °C; bit 19 selects the
		// -49 °C range. Tctl, as AMD's own tools and LibreHardwareMonitor show.
		v, ok := p.exec("ioctl_read_smn", 0x00059800)
		if !ok {
			return 0, false
		}
		c := float64(v>>21&0x7FF) * 0.125
		if v&(1<<19) != 0 {
			c -= 49
		}
		return c, true
	}
	// IA32_PACKAGE_THERM_STATUS: bits 22:16 are degrees below TjMax.
	v, ok := p.exec("ioctl_read_msr", 0x1B1)
	if !ok {
		return 0, false
	}
	return p.tjMax - float64(v>>16&0x7F), true
}

// coreTemp reads IA32_THERM_STATUS, which is per core: the MSR read runs on
// whichever CPU the calling thread is on, so the thread is pinned to the core.
func (p *pawnio) coreTemp(mask uintptr) (float64, bool) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	th := windows.CurrentThread()
	old, _, _ := procSetThreadAffinityMask.Call(uintptr(th), mask)
	if old == 0 {
		return 0, false
	}
	defer procSetThreadAffinityMask.Call(uintptr(th), old)
	v, ok := p.exec("ioctl_read_msr", 0x19C)
	if !ok || v&(1<<31) == 0 { // bit 31: reading valid
		return 0, false
	}
	return p.tjMax - float64(v>>16&0x7F), true
}

var procSetThreadAffinityMask = kernel32.NewProc("SetThreadAffinityMask")

// physicalCores is one affinity mask per physical core (hyper-threads share
// a sensor), in Windows' order.
// ponytail: first processor group only (<=64 logical CPUs); use the Ex API if bigger hosts need it.
var physicalCores = sync.OnceValue(func() []uintptr {
	var size uint32
	procGetLogicalProcessorInformation.Call(0, uintptr(unsafe.Pointer(&size)))
	if size == 0 {
		return nil
	}
	n := int(size) / int(unsafe.Sizeof(logicalProcInfo{}))
	buf := make([]logicalProcInfo, n+1)
	if r, _, _ := procGetLogicalProcessorInformation.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size))); r == 0 {
		return nil
	}
	var cores []uintptr
	for _, e := range buf[:n] {
		if e.Rel == 0 { // RelationProcessorCore
			cores = append(cores, uintptr(e.Mask)&-uintptr(e.Mask)) // lowest thread of the core
		}
	}
	return cores
})

func cpuFamily() int {
	// "AMD64 Family 25 Model 33 Stepping 2"
	fs := strings.Fields(regString(`HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "Identifier"))
	for i, f := range fs {
		if f == "Family" && i+1 < len(fs) {
			n, _ := strconv.Atoi(fs[i+1])
			return n
		}
	}
	return 0
}

// ---- IPMI -----------------------------------------------------------------

// ipmiPresent: Windows starts its IPMI driver only when a BMC is found.
func ipmiPresent() bool {
	m, err := mgr.Connect()
	if err != nil {
		return false
	}
	defer m.Disconnect()
	s, err := m.OpenService("IPMIDRV")
	if err != nil {
		return false
	}
	defer s.Close()
	st, err := s.Query()
	return err == nil && st.State == windows.SERVICE_RUNNING
}

// collectIPMI reads the BMC's temperature sensors. It runs in a child process
// (`unidash-agent ipmi`) so the WMI/COM machinery never stays in the agent.
func collectIPMI(m *Metrics) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		if oe, ok := err.(*ole.OleError); !ok || oe.Code() != 1 {
			return
		}
	}
	defer ole.CoUninitialize()
	b, err := newBMC()
	if err != nil {
		fmt.Fprintln(os.Stderr, "ipmi:", err)
		m.Gauge("unidash_ipmi_status", L("state", "error", "reason", reasonLabel(err)), 1)
		return
	}
	defer b.close()
	sensors := b.tempSensors()
	if len(sensors) == 0 {
		m.Gauge("unidash_ipmi_status", L("state", "no_sensors", "reason", "the BMC listed no temperature sensors"), 1)
		return
	}
	m.Gauge("unidash_ipmi_status", L("state", "ok", "reason", ""), 1)
	for _, s := range sensors {
		if c, ok := b.read(s); ok {
			kind := "board"
			switch n := strings.ToLower(s.name); {
			case strings.Contains(n, "cpu") || strings.Contains(n, "proc"):
				kind = "cpu"
			case strings.Contains(n, "dimm") || strings.Contains(n, "mem"):
				kind = "memory"
			}
			emitTemp(m, kind, s.name, "", c)
		}
	}
}

type bmc struct {
	svc, class, inst *ole.IDispatch
	path             string
}

func newBMC() (b *bmc, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%v", r)
		}
	}()
	unk, err := oleutil.CreateObject("WbemScripting.SWbemLocator")
	if err != nil {
		return nil, err
	}
	defer unk.Release()
	loc, err := unk.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return nil, err
	}
	defer loc.Release()
	b = &bmc{}
	b.svc = oleutil.MustCallMethod(loc, "ConnectServer", ".", `root\wmi`).ToIDispatch()
	b.class = oleutil.MustCallMethod(b.svc, "Get", "Microsoft_IPMI").ToIDispatch()
	set := oleutil.MustCallMethod(b.svc, "InstancesOf", "Microsoft_IPMI").ToIDispatch()
	defer set.Release()
	oleutil.ForEach(set, func(v *ole.VARIANT) error {
		if b.path == "" {
			o := v.ToIDispatch()
			b.path = oleutil.MustGetProperty(oleutil.MustGetProperty(o, "Path_").ToIDispatch(), "Path").ToString()
		}
		return nil
	})
	if b.path == "" {
		b.close()
		return nil, fmt.Errorf("no Microsoft_IPMI instance")
	}
	return b, nil
}

func (b *bmc) close() {
	if b.class != nil {
		b.class.Release()
	}
	if b.svc != nil {
		b.svc.Release()
	}
}

// cmd sends one request to the BMC and returns the response after its
// completion code, or false if the BMC refused it.
func (b *bmc) cmd(netfn, cmd byte, data ...byte) (resp []byte, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	methods := oleutil.MustGetProperty(b.class, "Methods_").ToIDispatch()
	defer methods.Release()
	method := oleutil.MustCallMethod(methods, "Item", "RequestResponse").ToIDispatch()
	defer method.Release()
	in := oleutil.MustCallMethod(oleutil.MustGetProperty(method, "InParameters").ToIDispatch(), "SpawnInstance_").ToIDispatch()
	defer in.Release()
	oleutil.MustPutProperty(in, "Command", cmd)
	oleutil.MustPutProperty(in, "Lun", byte(0))
	oleutil.MustPutProperty(in, "NetworkFunction", netfn)
	oleutil.MustPutProperty(in, "ResponderAddress", byte(0x20))
	if data == nil {
		data = []byte{}
	}
	oleutil.MustPutProperty(in, "RequestData", data)
	oleutil.MustPutProperty(in, "RequestDataSize", uint32(len(data)))
	out := oleutil.MustCallMethod(b.svc, "ExecMethod", b.path, "RequestResponse", in).ToIDispatch()
	defer out.Release()
	v := oleutil.MustGetProperty(out, "ResponseData")
	if v.VT&ole.VT_ARRAY == 0 {
		return nil, false
	}
	for _, x := range v.ToArray().ToValueArray() {
		switch n := x.(type) {
		case uint8:
			resp = append(resp, n)
		case int32:
			resp = append(resp, byte(n))
		case int64:
			resp = append(resp, byte(n))
		}
	}
	if len(resp) == 0 || resp[0] != 0 { // first byte is the completion code
		return nil, false
	}
	return resp[1:], true
}

type ipmiSensor struct {
	name       string
	number     byte
	full       bool
	format     byte // 0 unsigned, 1 one's complement, 2 two's complement
	m, b       int
	rExp, bExp int
}

// tempSensors walks the BMC's sensor data repository for temperature sensors
// in degrees C that the BMC itself owns.
func (b *bmc) tempSensors() []ipmiSensor {
	r, ok := b.cmd(0x0A, 0x22) // Reserve SDR Repository
	if !ok || len(r) < 2 {
		return nil
	}
	res := r[:2]
	var out []ipmiSensor
	for id, n := uint16(0), 0; id != 0xFFFF && n < 1024; n++ {
		next, rec := b.sdr(res, id)
		if rec == nil {
			break
		}
		id = next
		if s, ok := parseSDR(rec); ok {
			out = append(out, s)
		}
	}
	return out
}

// sdr reads one repository record in small pieces, as many BMCs return at
// most ~20 bytes per request.
func (b *bmc) sdr(res []byte, id uint16) (uint16, []byte) {
	get := func(off, n byte) []byte {
		r, ok := b.cmd(0x0A, 0x23, res[0], res[1], byte(id), byte(id>>8), off, n)
		if !ok || len(r) < 2+int(n) {
			return nil
		}
		return r
	}
	h := get(0, 5)
	if h == nil {
		return 0, nil
	}
	next := uint16(h[0]) | uint16(h[1])<<8
	rec := append([]byte(nil), h[2:7]...)
	for total := 5 + int(rec[4]); len(rec) < total; {
		n := min(16, total-len(rec))
		r := get(byte(len(rec)), byte(n))
		if r == nil {
			return next, nil
		}
		rec = append(rec, r[2:2+n]...)
	}
	return next, rec
}

func parseSDR(r []byte) (ipmiSensor, bool) {
	// Full (0x01) and compact (0x02) sensor records; offsets per IPMI 2.0 §43.
	if len(r) < 32 || (r[3] != 0x01 && r[3] != 0x02) || r[5] != 0x20 || r[12] != 0x01 || r[21] != 1 {
		return ipmiSensor{}, false // not BMC-owned, not temperature, or not °C
	}
	s := ipmiSensor{number: r[7], format: r[20] >> 6, m: 1}
	nameAt := 31
	if r[3] == 0x01 {
		if len(r) < 48 || s.format == 3 || r[23]&0x7F != 0 { // no reading, or non-linear
			return ipmiSensor{}, false
		}
		s.full = true
		s.m = signed(int(r[24])|int(r[25]>>6)<<8, 10)
		s.b = signed(int(r[26])|int(r[27]>>6)<<8, 10)
		s.rExp = signed(int(r[29]>>4), 4)
		s.bExp = signed(int(r[29]&0x0F), 4)
		nameAt = 47
	}
	if nameAt < len(r) {
		n := int(r[nameAt] & 0x1F)
		s.name = strings.TrimSpace(string(r[nameAt+1 : min(len(r), nameAt+1+n)]))
	}
	if s.name == "" {
		s.name = "Sensor " + strconv.Itoa(int(s.number))
	}
	return s, true
}

func signed(v, bits int) int {
	if v&(1<<(bits-1)) != 0 {
		v -= 1 << bits
	}
	return v
}

func (b *bmc) read(s ipmiSensor) (float64, bool) {
	r, ok := b.cmd(0x04, 0x2D, s.number)     // Get Sensor Reading
	if !ok || len(r) < 2 || r[1]&0x20 != 0 { // bit 5: reading unavailable
		return 0, false
	}
	return s.convert(r[0]), true
}

// convert applies the record's linear formula: (M*x + B*10^Bexp) * 10^Rexp.
func (s ipmiSensor) convert(raw byte) float64 {
	if !s.full {
		return float64(raw)
	}
	x := int(raw)
	switch s.format {
	case 1:
		if x&0x80 != 0 {
			x = -(^x & 0x7F)
		}
	case 2:
		x = int(int8(raw))
	}
	return (float64(s.m*x) + float64(s.b)*math.Pow10(s.bExp)) * math.Pow10(s.rExp)
}
