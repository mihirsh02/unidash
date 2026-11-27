package main

import (
	"encoding/binary"
	"regexp"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// A drive's temperature, by whichever of three routes the drive answers:
//
//  1. StorageDeviceTemperatureProperty - the generic one (Windows 10+).
//  2. The NVMe SMART/health log page, for NVMe drives whose driver does not
//     fill in (1).
//  3. ATA SMART attributes 194/190, for SATA drives.
//
// The first two work on a handle with no access rights on most systems, but
// some drivers refuse them without read access, and SMART needs read/write -
// so the drive is reopened with read/write for this (the agent runs as SYSTEM).
// A RAID controller's logical volume (HPE Smart Array, PERC) answers none of
// them: its drives are hidden behind the controller and only the BMC sees them.

const (
	ioctlSmartRcvDriveData  = 0x7C088
	storageProtocolSpecific = 50 // StorageDeviceProtocolSpecificProperty
)

// diskTemp returns the drive's temperature and the route that gave it.
// cachedDiskTemp is drive n's last temperature, refreshed in the background
// at most every five minutes. Reading it can take seconds - an HDD in standby
// spins up for a SMART read, a RAID controller stalls the ioctl - and a scrape
// must not wait for that, nor wake every disk every 30 s.
func cachedDiskTemp(n int) (float64, string, bool) {
	diskTempMu.Lock()
	defer diskTempMu.Unlock()
	t := diskTemps[n]
	if time.Since(t.at) >= 5*time.Minute && !t.busy {
		t.busy = true
		diskTemps[n] = t
		go func() {
			var c float64
			var how string
			var ok bool
			if h, err := openDevice(`\\.\PhysicalDrive` + itoa(n)); err == nil {
				c, how, ok = diskTemp(n, h)
				windows.CloseHandle(h)
			}
			diskTempMu.Lock()
			diskTemps[n] = diskTempReading{c: c, how: how, ok: ok, at: time.Now()}
			diskTempMu.Unlock()
		}()
	}
	return t.c, t.how, t.ok
}

type diskTempReading struct {
	c        float64
	how      string
	ok, busy bool
	at       time.Time
}

var (
	diskTempMu sync.Mutex
	diskTemps  = map[int]diskTempReading{}
)

func diskTemp(n int, h windows.Handle) (float64, string, bool) {
	rw, err := openDeviceRW(`\\.\PhysicalDrive` + itoa(n))
	if err == nil {
		defer windows.CloseHandle(rw)
		h = rw
	}
	temp := make([]byte, 64)
	// STORAGE_TEMPERATURE_DATA_DESCRIPTOR: InfoCount @12, first Temperature @26.
	if queryProperty(h, 10 /* StorageDeviceTemperatureProperty */, temp) && binary.LittleEndian.Uint16(temp[12:]) > 0 {
		if c := float64(int16(binary.LittleEndian.Uint16(temp[26:]))); c > 0 {
			return c, "storage", true
		}
	}
	if c, ok := nvmeTemp(h); ok {
		return c, "nvme", true
	}
	if c, ok := ataSmartTemp(h); ok {
		return c, "smart", true
	}
	return 0, "", false
}

func openDeviceRW(path string) (windows.Handle, error) {
	p, _ := windows.UTF16PtrFromString(path)
	return windows.CreateFile(p, windows.GENERIC_READ|windows.GENERIC_WRITE, fileShareReadWrite, nil, windows.OPEN_EXISTING, 0, 0)
}

// nvmeTemp reads log page 2 (SMART / Health Information); bytes 1-2 are the
// composite temperature in Kelvin.
func nvmeTemp(h windows.Handle) (float64, bool) {
	const specLen, logLen = 40, 512
	buf := make([]byte, 8+specLen+logLen)
	le := binary.LittleEndian
	le.PutUint32(buf[0:], storageProtocolSpecific)
	le.PutUint32(buf[4:], 0) // PropertyStandardQuery
	spec := buf[8:]
	le.PutUint32(spec[0:], 3)        // ProtocolTypeNvme
	le.PutUint32(spec[4:], 2)        // NVMeDataTypeLogPage
	le.PutUint32(spec[8:], 2)        // SMART / health log
	le.PutUint32(spec[16:], specLen) // data follows the spec
	le.PutUint32(spec[20:], logLen)
	if !ioctl(h, ioctlStorageQueryProperty, buf, unsafe.Pointer(&buf[0]), uint32(len(buf))) {
		return 0, false
	}
	// STORAGE_PROTOCOL_DATA_DESCRIPTOR: Version, Size, then the spec echoed
	// back, whose ProtocolDataOffset is relative to the spec's start.
	off := 8 + int(le.Uint32(buf[8+16:]))
	if off+3 > len(buf) {
		return 0, false
	}
	k := float64(le.Uint16(buf[off+1:]))
	if k <= 0 {
		return 0, false
	}
	return k - 273.15, true
}

// ataSmartTemp reads the SMART attribute table and returns attribute 194
// (temperature) or, failing that, 190 (airflow temperature).
func ataSmartTemp(h windows.Handle) (float64, bool) {
	// SENDCMDINPARAMS, byte-packed: cBufferSize, IDEREGS{features, count,
	// number, cylLow, cylHigh, driveHead, command, reserved}, bDriveNumber,
	// reserved[3], dwReserved[4], bBuffer[1].
	in := make([]byte, 33)
	binary.LittleEndian.PutUint32(in[0:], 512)
	copy(in[4:], []byte{0xD0, 1, 1, 0x4F, 0xC2, 0xA0, 0xB0, 0}) // SMART READ DATA
	out := make([]byte, 16+512)                                 // SENDCMDOUTPARAMS: size, DRIVERSTATUS, data
	if !ioctl(h, ioctlSmartRcvDriveData, in, unsafe.Pointer(&out[0]), uint32(len(out))) {
		return 0, false
	}
	data := out[16:]
	var airflow float64
	for i := 2; i+12 <= 2+30*12; i += 12 {
		switch data[i] {
		case 194:
			if c := float64(data[i+5]); c > 0 {
				return c, true
			}
		case 190:
			airflow = float64(data[i+5])
		}
	}
	return airflow, airflow > 0
}

// shorten keeps an error short enough for a label value.
// reasonLabel is an error as a label value from a small, fixed set: the
// HRESULT when there is one (0x80240022 - which says it exactly, and is what
// to search for), otherwise the message without its numbers, short. Free text
// in a label makes a new series per distinct message, kept for 30 days.
func reasonLabel(err error) string {
	s := err.Error()
	if m := hresultRe.FindString(s); m != "" {
		return strings.ToLower(m)
	}
	s = strings.Join(strings.Fields(digitsRe.ReplaceAllString(s, "#")), " ")
	if len(s) > 80 {
		s = s[:80]
	}
	return s
}

var (
	hresultRe = regexp.MustCompile(`0[xX][0-9A-Fa-f]{8}`)
	digitsRe  = regexp.MustCompile(`[0-9]+`)
)

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
