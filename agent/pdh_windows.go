package main

import (
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Performance counters, for the few values Windows only exposes that way
// (processor queue length, ACPI thermal zones). One query per counter path,
// opened once and reused.

var (
	procPdhOpenQuery                = pdh.NewProc("PdhOpenQueryW")
	procPdhAddEnglishCounter        = pdh.NewProc("PdhAddEnglishCounterW")
	procPdhCollectQueryData         = pdh.NewProc("PdhCollectQueryData")
	procPdhGetFormattedCounterValue = pdh.NewProc("PdhGetFormattedCounterValue")
	procPdhGetFormattedCounterArray = pdh.NewProc("PdhGetFormattedCounterArrayW")
	pdhMu                           sync.Mutex
	pdhCounters                     = map[string][2]uintptr{} // path -> query, counter
)

const (
	pdhFmtDouble  = 0x200
	pdhMoreData   = 0x800007D2
	pdhNoThrottle = 0x00008000 // PDH_FMT_NOCAP100
)

type pdhFmtValue struct {
	Status uint32
	_      uint32
	Value  float64
}

type pdhFmtItem struct {
	Name  *uint16
	Value pdhFmtValue
}

func pdhCounter(path string) (uintptr, uintptr, bool) {
	if c, ok := pdhCounters[path]; ok {
		return c[0], c[1], c[0] != 0
	}
	var q, c uintptr
	p, _ := windows.UTF16PtrFromString(path)
	if r, _, _ := procPdhOpenQuery.Call(0, 0, uintptr(unsafe.Pointer(&q))); r != 0 {
		pdhCounters[path] = [2]uintptr{}
		return 0, 0, false
	}
	if r, _, _ := procPdhAddEnglishCounter.Call(q, uintptr(unsafe.Pointer(p)), 0, uintptr(unsafe.Pointer(&c))); r != 0 {
		pdhCounters[path] = [2]uintptr{}
		return 0, 0, false
	}
	pdhCounters[path] = [2]uintptr{q, c}
	return q, c, true
}

func pdhValue(path string) (float64, bool) {
	pdhMu.Lock()
	defer pdhMu.Unlock()
	q, c, ok := pdhCounter(path)
	if !ok {
		return 0, false
	}
	if r, _, _ := procPdhCollectQueryData.Call(q); r != 0 {
		return 0, false
	}
	var v pdhFmtValue
	if r, _, _ := procPdhGetFormattedCounterValue.Call(c, pdhFmtDouble|pdhNoThrottle, 0, uintptr(unsafe.Pointer(&v))); r != 0 || v.Status != 0 {
		return 0, false
	}
	return v.Value, true
}

func pdhArray(path string) map[string]float64 {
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
	if r, _, _ := procPdhGetFormattedCounterArray.Call(c, pdhFmtDouble|pdhNoThrottle, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), 0); r != pdhMoreData || size == 0 {
		return nil
	}
	buf := make([]byte, size)
	if r, _, _ := procPdhGetFormattedCounterArray.Call(c, pdhFmtDouble|pdhNoThrottle, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&buf[0]))); r != 0 {
		return nil
	}
	out := map[string]float64{}
	for _, it := range unsafe.Slice((*pdhFmtItem)(unsafe.Pointer(&buf[0])), count) {
		if it.Value.Status == 0 {
			out[windows.UTF16PtrToString(it.Name)] = it.Value.Value
		}
	}
	return out
}
