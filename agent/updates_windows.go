package main

import (
	"fmt"
	"log"
	"regexp"
	"runtime"
	"time"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
)

// collectSlow asks the Windows Update Agent what is pending. A search takes
// seconds to minutes, so it runs every 3 hours, never on a scrape.
func collectSlow(m *Metrics) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		if oe, ok := err.(*ole.OleError); !ok || oe.Code() != 1 { // S_FALSE: already initialised
			return
		}
	}
	defer ole.CoUninitialize()

	ok := 0.0
	// Each attempt fills its own page, so a search that dies halfway leaves
	// nothing half-reported.
	r := NewMetrics()
	err := searchUpdates(r, updateSearch != "offline")
	if err != nil && updateSearch == "auto" {
		log.Printf("windows update: online search failed (%v), trying offline", err)
		r = NewMetrics()
		err = searchUpdates(r, false)
	}
	if err == nil {
		ok = 1
		m.Merge(r)
	} else {
		log.Printf("windows update: %v", err)
		// Said where UniDash can show it: nobody should need the server's log.
		m.Gauge("windows_update_error_info", L("error", reasonLabel(err)), 1)
	}
	m.Gauge("windows_exporter_collector_success", L("collector", "update"), ok)
	m.Gauge("windows_update_scrape_timestamp_seconds", nil, float64(time.Now().Unix()))
}

var reKB = regexp.MustCompile(`KB\d{4,}`)

// kbOf is the KB number in an update's title ("... (KB5034123)"), or "".
func kbOf(title string) string { return reKB.FindString(title) }

func searchUpdates(m *Metrics, online bool) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%v", r)
		}
	}()
	unk, err := oleutil.CreateObject("Microsoft.Update.Session")
	if err != nil {
		return err
	}
	defer unk.Release()
	session, err := unk.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return err
	}
	defer session.Release()
	searcher := oleutil.MustCallMethod(session, "CreateUpdateSearcher").ToIDispatch()
	defer searcher.Release()
	oleutil.MustPutProperty(searcher, "Online", online)

	res := oleutil.MustCallMethod(searcher, "Search", "IsInstalled=0 and IsHidden=0").ToIDispatch()
	defer res.Release()
	updates := oleutil.MustGetProperty(res, "Updates").ToIDispatch()
	defer updates.Release()
	n := int(oleutil.MustGetProperty(updates, "Count").Val)
	for i := range n {
		u := oleutil.MustGetProperty(updates, "Item", i).ToIDispatch()
		title := oleutil.MustGetProperty(u, "Title").ToString()
		sev := ""
		if v, err := oleutil.GetProperty(u, "MsrcSeverity"); err == nil && v.VT == ole.VT_BSTR {
			sev = v.ToString()
		}
		cat := ""
		cats := oleutil.MustGetProperty(u, "Categories").ToIDispatch()
		if int(oleutil.MustGetProperty(cats, "Count").Val) > 0 {
			c := oleutil.MustGetProperty(cats, "Item", 0).ToIDispatch()
			cat = oleutil.MustGetProperty(c, "Name").ToString()
			c.Release()
		}
		cats.Release()
		u.Release()
		m.Gauge("windows_update_pending_info", L("category", cat, "severity", sev, "title", title), 1)
	}

	// Newest successful install in the history (operation 1, result 2).
	if total := int(oleutil.MustCallMethod(searcher, "GetTotalHistoryCount").Val); total > 0 {
		h := oleutil.MustCallMethod(searcher, "QueryHistory", 0, min(total, 50)).ToIDispatch()
		var newest time.Time
		var title string
		for i := range int(oleutil.MustGetProperty(h, "Count").Val) {
			e := oleutil.MustGetProperty(h, "Item", i).ToIDispatch()
			op := oleutil.MustGetProperty(e, "Operation").Val
			rc := oleutil.MustGetProperty(e, "ResultCode").Val
			if d, ok := oleutil.MustGetProperty(e, "Date").Value().(time.Time); ok && op == 1 && rc == 2 && d.After(newest) {
				newest = d
				title = oleutil.MustGetProperty(e, "Title").ToString()
			}
			e.Release()
		}
		h.Release()
		if !newest.IsZero() {
			m.Gauge("updates_last_install_timestamp_seconds", nil, float64(newest.Unix()))
			// Which one it was: the dashboard names the KB beside the date.
			m.Gauge("windows_update_last_install_info", L("title", title, "kb", kbOf(title)), 1)
		}
	}
	return nil
}
