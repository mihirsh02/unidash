package main

import (
	"testing"
	"time"
)

const xml4624 = `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Microsoft-Windows-Security-Auditing' Guid='{54849625-5478-4994-a5ba-3e3b0328c30d}'/><EventID>4624</EventID><Version>2</Version><Level>0</Level><Task>12544</Task><Opcode>0</Opcode><Keywords>0x8020000000000000</Keywords><TimeCreated SystemTime='2026-10-29T10:44:03.1234567Z'/><EventRecordID>987654</EventRecordID><Correlation/><Execution ProcessID='812' ThreadID='900'/><Channel>Security</Channel><Computer>WIN-1</Computer><Security/></System><EventData><Data Name='SubjectUserSid'>S-1-5-18</Data><Data Name='TargetUserName'>amit.gaur</Data><Data Name='TargetDomainName'>CRIMSONI</Data><Data Name='TargetLogonId'>0x1a2b3c</Data><Data Name='LogonType'>10</Data><Data Name='IpAddress'>192.168.0.45</Data><Data Name='ElevatedToken'>%%1842</Data></EventData></Event>`

func TestParseEventXML(t *testing.T) {
	r, err := parseEventXML([]byte(xml4624))
	if err != nil {
		t.Fatal(err)
	}
	if r.RecordID != 987654 || r.ID != 4624 || r.PID != 812 {
		t.Fatalf("%+v", r)
	}
	if r.Time.Year() != 2026 || r.Time.Hour() != 10 || r.Time.Minute() != 44 {
		t.Fatalf("time %v", r.Time)
	}
	if r.Data["TargetLogonId"] != "0x1a2b3c" || r.Data["IpAddress"] != "192.168.0.45" || r.Data["LogonType"] != "10" {
		t.Fatalf("data %v", r.Data)
	}
}

func timeAgo(hours int) time.Time { return time.Now().Add(-time.Duration(hours) * time.Hour) }

func TestQueryEventsReadsTheSystemLog(t *testing.T) {
	// The System log is readable by anyone; 7036 (service state) is frequent.
	recs, err := queryEvents("System", []int{7036, 7040, 7045, 1074, 6005, 6006, 12, 13}, 0, timeAgo(24*30), 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(recs) == 0 {
		t.Skip("no such events in the last 30 days")
	}
	last := uint64(0)
	for _, r := range recs {
		if r.RecordID <= last || r.ID == 0 || r.Time.IsZero() || r.Log != "System" {
			t.Fatalf("record %+v after %d", r, last)
		}
		last = r.RecordID
	}
	// The second page starts after the first's last record.
	more, err := queryEvents("System", []int{7036, 7040, 7045, 1074, 6005, 6006, 12, 13}, last, timeAgo(24*30), 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(more) > 0 && more[0].RecordID <= last {
		t.Fatalf("cursor not honoured: %d after %d", more[0].RecordID, last)
	}
	if !channelExists("System") || channelExists("No-Such-Channel/Operational") {
		t.Fatal("channelExists")
	}
	t.Logf("%d + %d record(s), first %v", len(recs), len(more), recs[0].Time)
}
