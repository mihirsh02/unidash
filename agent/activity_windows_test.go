package main

import (
	"context"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func rec(id int, recID uint64, pid uint32, at time.Time, kv ...string) evtRecord {
	r := evtRecord{Log: "Security", ID: id, RecordID: recID, PID: pid, Time: at, Data: map[string]string{}}
	for i := 0; i+1 < len(kv); i += 2 {
		r.Data[kv[i]] = kv[i+1]
	}
	return r
}

func TestWinSessions(t *testing.T) {
	r := newWinReader()
	r.selfExe = "unidash-agent.exe"
	t0 := time.Date(2026, 10, 29, 16, 14, 0, 0, time.UTC)
	steps := []struct {
		name string
		rec  evtRecord
		want *activityEvent // nil: dropped
	}{
		{"rdp sign-in, filtered token", rec(4624, 1, 812, t0, "TargetUserName", "amit.gaur", "TargetDomainName", "WIN-1", "TargetLogonId", "0xA", "LogonType", "10", "IpAddress", "192.168.0.45", "ElevatedToken", "%%1843"),
			&activityEvent{Kind: "login", User: "amit.gaur", Source: "192.168.0.45", Method: "rdp", Session: "0xA", Key: "sec:1"}},
		{"linked full token: same session, no second sign-in", rec(4624, 2, 812, t0.Add(time.Second), "TargetUserName", "amit.gaur", "TargetDomainName", "WIN-1", "TargetLogonId", "0xB", "LogonType", "10", "IpAddress", "192.168.0.45", "ElevatedToken", "%%1842"),
			nil},
		{"network logon dropped", rec(4624, 3, 812, t0, "TargetUserName", "amit.gaur", "TargetLogonId", "0xC", "LogonType", "3", "IpAddress", "10.0.0.1"), nil},
		{"machine account dropped", rec(4624, 4, 812, t0, "TargetUserName", "WIN-1$", "TargetLogonId", "0xD", "LogonType", "2"), nil},
		{"powershell under filtered token", rec(4688, 5, 4, t0.Add(4*time.Minute), "SubjectUserName", "amit.gaur", "SubjectLogonId", "0xA", "NewProcessId", "0x1f4", "NewProcessName", `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, "CommandLine", `"powershell.exe"`, "ParentProcessName", `C:\Windows\explorer.exe`, "TokenElevationType", "%%1938"),
			&activityEvent{Kind: "command", User: "amit.gaur", Session: "0xA", Detail: `"powershell.exe"`, Key: "sec:5"}},
		{"cmdlet typed in it", evtRecord{Log: "Microsoft-Windows-PowerShell/Operational", ID: 4104, RecordID: 9, PID: 500, Time: t0.Add(4*time.Minute + 10*time.Second), Data: map[string]string{"ScriptBlockText": "Get-Service MSSQLSERVER", "Path": ""}},
			&activityEvent{Kind: "command", User: "amit.gaur", Session: "0xA", Detail: "Get-Service MSSQLSERVER", Key: "ps:9"}},
		{"the exe that cmdlet started, same second, dropped", rec(4688, 6, 4, t0.Add(4*time.Minute+10*time.Second), "SubjectUserName", "amit.gaur", "SubjectLogonId", "0xA", "NewProcessId", "0x200", "NewProcessName", `C:\Windows\System32\sc.exe`, "CommandLine", `sc query`, "ProcessId", "0x1f4", "TokenElevationType", "%%1938"), nil},
		{"a script file dropped", evtRecord{Log: "Microsoft-Windows-PowerShell/Operational", ID: 4104, RecordID: 10, PID: 500, Time: t0, Data: map[string]string{"ScriptBlockText": "Get-Service", "Path": `C:\x.ps1`}}, nil},
		{"services.msc under the full token is an elevation", rec(4688, 7, 4, t0.Add(5*time.Minute), "SubjectUserName", "amit.gaur", "SubjectLogonId", "0xB", "NewProcessId", "0x300", "NewProcessName", `C:\Windows\System32\mmc.exe`, "CommandLine", `"C:\Windows\system32\mmc.exe" "C:\Windows\system32\services.msc"`, "TokenElevationType", "%%1937"),
			&activityEvent{Kind: "elevation", User: "amit.gaur", Session: "0xA", Detail: `"C:\Windows\system32\mmc.exe" "C:\Windows\system32\services.msc"`, Key: "sec:7"}},
		{"SYSTEM dropped", rec(4688, 8, 4, t0, "SubjectUserName", "WIN-1$", "SubjectLogonId", "0x3e7", "NewProcessId", "0x400", "NewProcessName", `C:\Windows\System32\svchost.exe`, "CommandLine", "svchost -k x"), nil},
		{"conhost dropped", rec(4688, 11, 4, t0, "SubjectUserName", "amit.gaur", "SubjectLogonId", "0xA", "NewProcessId", "0x500", "NewProcessName", `C:\Windows\System32\conhost.exe`, "CommandLine", "conhost 0x4"), nil},
		{"the agent itself dropped", rec(4688, 12, 4, t0, "SubjectUserName", "amit.gaur", "SubjectLogonId", "0xA", "NewProcessId", "0x600", "NewProcessName", `C:\Program Files\UniDash\unidash-agent.exe`, "CommandLine", "unidash-agent.exe metrics"), nil},
		{"rdp disconnect", rec(4779, 13, 812, t0.Add(10*time.Minute), "AccountName", "amit.gaur", "LogonID", "0xA", "ClientAddress", "192.168.0.45"),
			&activityEvent{Kind: "session_disconnect", User: "amit.gaur", Source: "192.168.0.45", Session: "0xA", Key: "sec:13"}},
		{"rdp reconnect", rec(4778, 14, 812, t0.Add(12*time.Minute), "AccountName", "amit.gaur", "LogonID", "0xA", "ClientAddress", "192.168.0.45"),
			&activityEvent{Kind: "session_reconnect", User: "amit.gaur", Source: "192.168.0.45", Session: "0xA", Key: "sec:14"}},
		{"a machine account failing is not a person", rec(4625, 99, 812, t0, "TargetUserName", "WIN-1$", "LogonType", "3", "IpAddress", "-", "Status", "0xc000006d", "SubStatus", "0xc000006a"), nil},
		{"failed sign-in, bad password", rec(4625, 15, 812, t0, "TargetUserName", "user1", "LogonType", "10", "IpAddress", "192.168.0.100", "Status", "0xc000006d", "SubStatus", "0xc000006a"),
			&activityEvent{Kind: "failed_login", User: "user1", Source: "192.168.0.100", Method: "rdp", Detail: "bad password", Key: "sec:15"}},
		{"sign-out of the filtered token", rec(4634, 16, 812, t0.Add(20*time.Minute), "TargetUserName", "amit.gaur", "TargetLogonId", "0xA", "LogonType", "10"),
			&activityEvent{Kind: "logout", User: "amit.gaur", Source: "192.168.0.45", Method: "rdp", Session: "0xA", Key: "sec:16"}},
		{"sign-out of the linked token: nothing", rec(4634, 17, 812, t0.Add(20*time.Minute), "TargetUserName", "amit.gaur", "TargetLogonId", "0xB", "LogonType", "10"), nil},
		{"a logoff for an unknown network logon dropped", rec(4634, 18, 812, t0, "TargetUserName", "svc", "TargetLogonId", "0xF", "LogonType", "3"), nil},
	}
	for _, s := range steps {
		got, ok := r.handle(s.rec)
		if (s.want == nil) == ok {
			t.Fatalf("%s: ok=%v got %+v", s.name, ok, got)
		}
		if !ok {
			continue
		}
		if !got.At.Equal(s.rec.Time) {
			t.Fatalf("%s: at %v", s.name, got.At)
		}
		got.At = time.Time{}
		if got != *s.want {
			t.Fatalf("%s:\n got %+v\nwant %+v", s.name, got, *s.want)
		}
	}
	if _, open := r.sessions["0xA"]; open {
		t.Fatal("session 0xA still open after its logoff")
	}
}

func TestWinLinkedTokenFirstAndCachedNoise(t *testing.T) {
	r := newWinReader()
	t0 := time.Date(2026, 10, 29, 16, 14, 0, 0, time.UTC)
	// The full token's 4624 lands before the filtered one's (0.2 ms apart on
	// a real host): still one session, named after the filtered id.
	if _, ok := r.handle(rec(4624, 1, 1, t0, "TargetUserName", "mihir", "TargetLogonId", "0xFULL", "LogonType", "2", "IpAddress", "-", "ElevatedToken", "%%1842")); !ok {
		t.Fatal("first sign-in dropped")
	}
	if _, ok := r.handle(rec(4624, 2, 1, t0.Add(time.Millisecond), "TargetUserName", "mihir", "TargetLogonId", "0xFILT", "LogonType", "2", "IpAddress", "-", "ElevatedToken", "%%1843")); ok {
		t.Fatal("the linked token is not a second sign-in")
	}
	e, ok := r.handle(rec(4688, 3, 4, t0.Add(time.Minute), "SubjectUserName", "mihir", "SubjectLogonId", "0xFULL", "NewProcessId", "0x1", "NewProcessName", `C:\x\mmc.exe`, "CommandLine", "mmc", "TokenElevationType", "%%1937"))
	if !ok || e.Kind != "elevation" {
		t.Fatalf("full-token process: %+v %v", e, ok)
	}
	e, ok = r.handle(rec(4688, 4, 4, t0.Add(time.Minute), "SubjectUserName", "mihir", "SubjectLogonId", "0xFILT", "NewProcessId", "0x2", "NewProcessName", `C:\x\cmd.exe`, "CommandLine", "cmd", "TokenElevationType", "%%1938"))
	if !ok || e.Kind != "command" {
		t.Fatalf("filtered-token process: %+v %v", e, ok)
	}
	// Cached-credential logons (type 11) are one-second re-checks on a
	// workstation, not a person signing in.
	if _, ok := r.handle(rec(4624, 5, 1, t0, "TargetUserName", "mihir", "TargetLogonId", "0xC", "LogonType", "11")); ok {
		t.Fatal("type 11 reported")
	}
}

func TestWinSessionsSeenOnlyByLSA(t *testing.T) {
	// Both UAC tokens signed in before the agent did: LSA fills them in, and
	// the same sign-in time makes them one session; the full token's
	// processes (TokenElevationType %%1937) are elevations.
	r := newWinReader()
	t0 := time.Date(2026, 10, 29, 12, 0, 0, 0, time.UTC)
	defer func(old func(string) (string, string, time.Time, bool)) { lsaLookup = old }(lsaLookup)
	lsaLookup = func(id string) (string, string, time.Time, bool) {
		switch id {
		case "0xF1", "0xF2":
			return "mihir", "console", t0, true
		}
		return "", "", time.Time{}, false
	}
	e, ok := r.handle(rec(4688, 1, 4, t0.Add(time.Hour), "SubjectUserName", "mihir", "SubjectLogonId", "0xF1", "NewProcessId", "0x1", "NewProcessName", `C:\x\bash.exe`, "CommandLine", "bash -c ls", "TokenElevationType", "%%1938"))
	if !ok || e.Kind != "command" || e.Session != "0xF1" {
		t.Fatalf("filtered: %+v %v", e, ok)
	}
	e, ok = r.handle(rec(4688, 2, 4, t0.Add(time.Hour), "SubjectUserName", "mihir", "SubjectLogonId", "0xF2", "NewProcessId", "0x2", "NewProcessName", `C:\x\mmc.exe`, "CommandLine", "mmc", "TokenElevationType", "%%1937"))
	if !ok || e.Kind != "elevation" || e.Session != "0xF1" {
		t.Fatalf("full: %+v %v", e, ok)
	}
	if _, ok := r.handle(rec(4688, 3, 4, t0.Add(time.Hour), "SubjectUserName", "x", "SubjectLogonId", "0xF9", "NewProcessId", "0x3", "NewProcessName", `C:\x\a.exe`, "CommandLine", "a")); ok {
		t.Fatal("a logon LSA does not know is nothing")
	}
	// A cmdlet typed in the full token's powershell is an elevation, in the
	// filtered one's a command - whichever token the session was named after.
	r.handle(rec(4688, 4, 4, t0.Add(time.Hour), "SubjectUserName", "mihir", "SubjectLogonId", "0xF2", "NewProcessId", "0x20", "NewProcessName", `C:\x\powershell.exe`, "CommandLine", "powershell", "TokenElevationType", "%%1937"))
	e, ok = r.handle(evtRecord{Log: psLog, ID: 4104, RecordID: 5, PID: 0x20, Time: t0.Add(time.Hour), Data: map[string]string{"ScriptBlockText": "Restart-Service x"}})
	if !ok || e.Kind != "elevation" || e.Session != "0xF1" {
		t.Fatalf("cmdlet in the full token's shell: %+v %v", e, ok)
	}
	r.handle(rec(4688, 6, 4, t0.Add(time.Hour), "SubjectUserName", "mihir", "SubjectLogonId", "0xF1", "NewProcessId", "0x21", "NewProcessName", `C:\x\powershell.exe`, "CommandLine", "powershell", "TokenElevationType", "%%1938"))
	e, ok = r.handle(evtRecord{Log: psLog, ID: 4104, RecordID: 7, PID: 0x21, Time: t0.Add(time.Hour), Data: map[string]string{"ScriptBlockText": "Get-Service x"}})
	if !ok || e.Kind != "command" {
		t.Fatalf("cmdlet in the filtered token's shell: %+v %v", e, ok)
	}
	// PowerShell's own prompt-time blocks are not something anyone typed.
	if _, ok := r.handle(evtRecord{Log: psLog, ID: 4104, RecordID: 8, PID: 0x21, Time: t0.Add(time.Hour), Data: map[string]string{"ScriptBlockText": "$global:?"}}); ok {
		t.Fatal("$global:? reported")
	}
}

func TestWinStateRoundTrip(t *testing.T) {
	stateDir = t.TempDir()
	r := newWinReader()
	s := &winSession{ID: "0xA", User: "u", Method: "rdp", Linked: "0xB"}
	r.sessions["0xA"], r.sessions["0xB"] = s, s
	r.commit()
	back := newActivityReader().(*winReader)
	if back.sessions["0xA"] == nil || back.sessions["0xA"] != back.sessions["0xB"] {
		t.Fatalf("linked token not restored to the same session: %v", back.sessions)
	}
	if back.sessions["0xA"].ID != "0xA" || back.sessions["0xA"].Linked != "0xB" {
		t.Fatalf("%+v", back.sessions["0xA"])
	}
}

func TestWinReaderCursorJSON(t *testing.T) {
	c := winCursor{Sec: 10, PS: 20, PS7: 30}
	s := c.String()
	var back winCursor
	back.parse(s)
	if back != c {
		t.Fatalf("%q -> %+v", s, back)
	}
	back.parse("")
	if back != (winCursor{}) {
		t.Fatalf("empty -> %+v", back)
	}
}

func TestFailedLoginReasons(t *testing.T) {
	for sub, want := range map[string]string{"0xc000006a": "bad password", "0xc0000064": "no such user", "0xc0000234": "locked out", "0xc0000071": "password expired", "0xc0000072": "account disabled", "0x0": "status 0xc000006d"} {
		if got := failedReason("0xc000006d", sub); got != want {
			t.Fatalf("%s: %q", sub, got)
		}
	}
}

func TestLsaSessionDataOnThisMachine(t *testing.T) {
	out, err := runOutput("powershell.exe", "-NoProfile", "-Command",
		"(Get-CimInstance Win32_LogonSession | Where-Object { $_.LogonType -in 2,10,11 } | Select-Object -First 1).LogonId")
	id := strings.TrimSpace(out)
	if err != nil || id == "" {
		t.Skip("no interactive logon session found via CIM")
	}
	n, _ := strconv.ParseUint(id, 10, 64)
	user, method, start, ok := lsaSessionData("0x" + strconv.FormatUint(n, 16))
	if !ok || user == "" || method == "" || start.Year() < 2020 || start.After(time.Now()) {
		t.Fatalf("logon %s: user %q method %q start %v ok %v", id, user, method, start, ok)
	}
	t.Logf("logon %s: %s via %s since %v", id, user, method, start)
}

func stubQuery(t *testing.T, pages map[string][]evtRecord) *[]string {
	t.Helper()
	calls := &[]string{}
	old, oldNewest := evtQuery, evtNewest
	t.Cleanup(func() { evtQuery, evtNewest = old, oldNewest })
	evtQuery = func(channel string, _ []int, after uint64, _ time.Time, _ int) ([]evtRecord, error) {
		*calls = append(*calls, channel+">"+strconv.FormatUint(after, 10))
		var out []evtRecord
		for _, r := range pages[channel] {
			if r.RecordID > after {
				out = append(out, r)
			}
		}
		return out, nil
	}
	evtNewest = func(channel string) uint64 {
		var n uint64
		for _, r := range pages[channel] {
			n = max(n, r.RecordID)
		}
		return n
	}
	return calls
}

func TestWinReadRollsBackUntilCommitted(t *testing.T) {
	stateDir = t.TempDir()
	t0 := time.Now().Add(-time.Minute)
	stubQuery(t, map[string][]evtRecord{secLog: {
		rec(4624, 1, 1, t0, "TargetUserName", "u", "TargetLogonId", "0xA", "LogonType", "10", "IpAddress", "1.2.3.4"),
		rec(4634, 2, 1, t0, "TargetUserName", "u", "TargetLogonId", "0xA", "LogonType", "10"),
	}})
	r := newWinReader()
	ev, next, err := r.read(context.Background(), "", 200)
	if err != nil || len(ev) != 2 || ev[1].Kind != "logout" {
		t.Fatalf("%v %v %v", ev, next, err)
	}
	r.rollback() // the post failed: the same records must give the same logout again
	ev, _, _ = r.read(context.Background(), "", 200)
	if len(ev) != 2 || ev[1].Kind != "logout" {
		t.Fatalf("after rollback: %+v", ev)
	}
	r.commit()
	if _, open := r.sessions["0xA"]; open {
		t.Fatal("committed session still open")
	}
	if _, err := os.Stat(statePath("activity.json")); err != nil {
		t.Fatal("state not saved on commit")
	}
}

func TestWinClearedLogResetsCursor(t *testing.T) {
	stateDir = t.TempDir()
	calls := stubQuery(t, map[string][]evtRecord{secLog: {rec(4624, 5, 1, time.Now(), "TargetUserName", "u", "TargetLogonId", "0xA", "LogonType", "10", "IpAddress", "-")}})
	r := newWinReader()
	ev, next, _ := r.read(context.Background(), (winCursor{Sec: 900000}).String(), 200)
	if len(ev) != 1 {
		t.Fatalf("after a cleared log: %+v calls %v", ev, *calls)
	}
	var c winCursor
	c.parse(next)
	if c.Sec != 5 {
		t.Fatalf("cursor %+v", c)
	}
}

func TestWinMapsArePruned(t *testing.T) {
	stateDir = t.TempDir()
	stubQuery(t, map[string][]evtRecord{})
	r := newWinReader()
	old := time.Now().Add(-31 * 24 * time.Hour)
	r.sessions["0xOLD"] = &winSession{ID: "0xOLD", User: "u", Seen: old}
	r.lastPS[7] = old
	r.pids["0x7"], r.pidAt["0x7"] = "0xOLD", old
	r.read(context.Background(), "", 200)
	r.commit()
	if len(r.sessions) != 0 || len(r.lastPS) != 0 || len(r.pids) != 0 {
		t.Fatalf("not pruned: %d %d %d", len(r.sessions), len(r.lastPS), len(r.pids))
	}
}

func TestLsaMissesAreCached(t *testing.T) {
	r := newWinReader()
	calls := 0
	defer func(old func(string) (string, string, time.Time, bool)) { lsaLookup = old }(lsaLookup)
	lsaLookup = func(string) (string, string, time.Time, bool) { calls++; return "", "", time.Time{}, false }
	for i := 0; i < 3; i++ {
		r.session("0x3e7")
	}
	if calls != 1 {
		t.Fatalf("%d LSA calls for the same unknown id", calls)
	}
}
