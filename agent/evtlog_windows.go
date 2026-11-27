package main

// Reading the Windows event log through wevtapi.dll: a query by channel,
// event ids, record id and time, rendered to XML and decoded. No PowerShell.

import (
	"encoding/xml"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	wevtapi      = windows.NewLazySystemDLL("wevtapi.dll")
	pEvtQuery    = wevtapi.NewProc("EvtQuery")
	pEvtNext     = wevtapi.NewProc("EvtNext")
	pEvtRender   = wevtapi.NewProc("EvtRender")
	pEvtClose    = wevtapi.NewProc("EvtClose")
	pEvtOpenLog  = wevtapi.NewProc("EvtOpenLog")
	evtQueryFlag = uintptr(0x1 | 0x100) // EvtQueryChannelPath | EvtQueryForwardDirection
)

const (
	evtRenderEventXml = 1
	errorNoMoreItems  = 259
	errorInsufficient = 122
)

type evtRecord struct {
	Log      string
	RecordID uint64
	ID       int
	Time     time.Time
	PID      uint32
	Data     map[string]string
}

type evtXML struct {
	System struct {
		EventID       int    `xml:"EventID"`
		EventRecordID uint64 `xml:"EventRecordID"`
		TimeCreated   struct {
			SystemTime string `xml:"SystemTime,attr"`
		} `xml:"TimeCreated"`
		Execution struct {
			ProcessID uint32 `xml:"ProcessID,attr"`
		} `xml:"Execution"`
	} `xml:"System"`
	EventData struct {
		Data []struct {
			Name  string `xml:"Name,attr"`
			Value string `xml:",chardata"`
		} `xml:"Data"`
	} `xml:"EventData"`
}

func parseEventXML(b []byte) (evtRecord, error) {
	var x evtXML
	if err := xml.Unmarshal(b, &x); err != nil {
		return evtRecord{}, err
	}
	r := evtRecord{RecordID: x.System.EventRecordID, ID: x.System.EventID, PID: x.System.Execution.ProcessID, Data: map[string]string{}}
	r.Time, _ = time.Parse(time.RFC3339Nano, x.System.TimeCreated.SystemTime)
	for _, d := range x.EventData.Data {
		r.Data[d.Name] = d.Value
	}
	return r, nil
}

// queryEvents reads up to limit events of the given ids from channel, with
// a record id above afterRecord and a time at or after since, oldest first.
func queryEvents(channel string, ids []int, afterRecord uint64, since time.Time, limit int) ([]evtRecord, error) {
	or := make([]string, len(ids))
	for i, id := range ids {
		or[i] = "EventID=" + strconv.Itoa(id)
	}
	q := fmt.Sprintf("*[System[(%s) and EventRecordID > %d and TimeCreated[@SystemTime>='%s']]]",
		strings.Join(or, " or "), afterRecord, since.UTC().Format("2006-01-02T15:04:05.000Z"))
	ch, _ := windows.UTF16PtrFromString(channel)
	qp, _ := windows.UTF16PtrFromString(q)
	h, _, err := pEvtQuery.Call(0, uintptr(unsafe.Pointer(ch)), uintptr(unsafe.Pointer(qp)), evtQueryFlag)
	if h == 0 {
		return nil, fmt.Errorf("EvtQuery %s: %w", channel, err)
	}
	defer pEvtClose.Call(h)

	var out []evtRecord
	buf := make([]uint16, 64*1024)
	handles := make([]uintptr, 64)
	for len(out) < limit {
		var got uint32
		want := min(len(handles), limit-len(out))
		ok, _, err := pEvtNext.Call(h, uintptr(want), uintptr(unsafe.Pointer(&handles[0])), 5000, 0, uintptr(unsafe.Pointer(&got)))
		if ok == 0 {
			if errno, is := err.(windows.Errno); is && errno == errorNoMoreItems {
				break
			}
			return out, fmt.Errorf("EvtNext %s: %w", channel, err)
		}
		for _, eh := range handles[:got] {
			var used, props uint32
			ok, _, err := pEvtRender.Call(0, eh, evtRenderEventXml, uintptr(len(buf)*2), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&used)), uintptr(unsafe.Pointer(&props)))
			if ok == 0 {
				if errno, is := err.(windows.Errno); is && errno == errorInsufficient {
					buf = make([]uint16, used/2+1)
					ok, _, err = pEvtRender.Call(0, eh, evtRenderEventXml, uintptr(len(buf)*2), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&used)), uintptr(unsafe.Pointer(&props)))
				}
			}
			if ok != 0 && used >= 2 {
				n := used/2 - 1 // without the terminator
				if int(n) > len(buf) {
					n = uint32(len(buf))
				}
				if r, perr := parseEventXML([]byte(string(utf16.Decode(buf[:n])))); perr == nil {
					r.Log = channel
					out = append(out, r)
				}
			}
			pEvtClose.Call(eh)
		}
		if got == 0 {
			break
		}
	}
	return out, nil
}

// newestRecordID is the channel's last record id (0 when empty or
// unreadable): a cursor above it means the log was cleared.
func newestRecordID(channel string) uint64 {
	ch, _ := windows.UTF16PtrFromString(channel)
	qp, _ := windows.UTF16PtrFromString("*")
	h, _, _ := pEvtQuery.Call(0, uintptr(unsafe.Pointer(ch)), uintptr(unsafe.Pointer(qp)), 0x1|0x200) // ChannelPath | ReverseDirection
	if h == 0 {
		return 0
	}
	defer pEvtClose.Call(h)
	var eh uintptr
	var got uint32
	if ok, _, _ := pEvtNext.Call(h, 1, uintptr(unsafe.Pointer(&eh)), 2000, 0, uintptr(unsafe.Pointer(&got))); ok == 0 || got == 0 {
		return 0
	}
	defer pEvtClose.Call(eh)
	buf := make([]uint16, 16*1024)
	var used, props uint32
	if ok, _, _ := pEvtRender.Call(0, eh, evtRenderEventXml, uintptr(len(buf)*2), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&used)), uintptr(unsafe.Pointer(&props))); ok == 0 || used < 2 {
		return 0
	}
	r, err := parseEventXML([]byte(string(utf16.Decode(buf[:used/2-1]))))
	if err != nil {
		return 0
	}
	return r.RecordID
}

// channelExists says whether a log is on this machine (PowerShell 7's is
// not always).
func channelExists(channel string) bool {
	ch, _ := windows.UTF16PtrFromString(channel)
	h, _, _ := pEvtOpenLog.Call(0, uintptr(unsafe.Pointer(ch)), 1) // EvtOpenChannelPath
	if h == 0 {
		return false
	}
	pEvtClose.Call(h)
	return true
}
