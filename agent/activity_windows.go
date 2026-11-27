package main

// Windows activity: the Security log (sign-ins 4624, failures 4625,
// sign-outs 4634/4647, RDP 4778/4779, process creation 4688) and
// PowerShell's script block log (4104), as sessions keyed by Logon ID.
//
// UAC gives an admin two logons a moment apart - the filtered token and the
// linked full token. They are one session here, under the filtered id; a
// process under the full id is an elevation, under the filtered one a
// command. SYSTEM, services and network logons are never sessions, which is
// what keeps the agent's own runs out.

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	secLog = "Security"
	psLog  = "Microsoft-Windows-PowerShell/Operational"
	ps7Log = "PowerShellCore/Operational"
)

var (
	secIDs    = []int{4624, 4625, 4634, 4647, 4688, 4778, 4779}
	noiseExes = map[string]bool{"conhost.exe": true, "dllhost.exe": true, "backgroundtaskhost.exe": true, "runtimebroker.exe": true, "svchost.exe": true, "werfault.exe": true, "searchprotocolhost.exe": true}
	// Type 11 (cached credentials) is left out: on a workstation it is a one-second re-check at unlock, not a person signing in.
	logonKinds = map[string]string{"2": "console", "10": "rdp"}
	// auditpol subcategory GUIDs: Logon, Logoff, Other Logon/Logoff Events, Process Creation.
	auditSubs = map[string]string{
		"Logon":                     "{0CCE9215-69AE-11D9-BED3-505054503030}",
		"Logoff":                    "{0CCE9216-69AE-11D9-BED3-505054503030}",
		"Other Logon/Logoff Events": "{0CCE921C-69AE-11D9-BED3-505054503030}",
		"Process Creation":          "{0CCE922B-69AE-11D9-BED3-505054503030}",
	}
)

type winSession struct {
	ID                   string // the logon id the sign-in was reported under
	User, Source, Method string
	Start                time.Time // the sign-in; LSA's logon time for one the agent did not see
	Linked               string    // the other UAC token's logon id, when there is one
	Full                 string    // which of the two is the full (elevated) token, once an event has said
	Seen                 time.Time // the last event; for the state file
}

type winCursor struct {
	Sec, PS, PS7 uint64
}

func (c winCursor) String() string { b, _ := json.Marshal(c); return string(b) }
func (c *winCursor) parse(s string) {
	*c = winCursor{}
	json.Unmarshal([]byte(s), c)
}

// Stubbed in tests.
var (
	evtQuery  = queryEvents
	evtNewest = newestRecordID
)

type winReader struct {
	sessions map[string]*winSession // by logon id, both the filtered and the linked id
	pids     map[string]string      // process id (hex) -> logon id, the last hour
	pidAt    map[string]time.Time
	lastPS   map[uint32]time.Time // powershell pid -> when it last logged a 4104
	unknown  map[string]time.Time // logon ids LSA did not know, not asked again for an hour
	saved    []byte               // the session map as of the last commit (JSON), for rollback
	selfExe  string
	hasPS7   bool
	warned   string
}

func newWinReader() *winReader {
	exe, _ := os.Executable()
	return &winReader{
		sessions: map[string]*winSession{}, pids: map[string]string{}, pidAt: map[string]time.Time{},
		lastPS: map[uint32]time.Time{}, unknown: map[string]time.Time{}, selfExe: strings.ToLower(filepath.Base(exe)),
	}
}

// Only the named entries are kept; a linked token shares its struct.
func (r *winReader) namedJSON() []byte {
	named := map[string]*winSession{}
	for k, s := range r.sessions {
		if k == s.ID {
			named[k] = s
		}
	}
	b, _ := json.Marshal(named)
	return b
}

func (r *winReader) loadSessions(b []byte) {
	r.sessions = map[string]*winSession{}
	json.Unmarshal(b, &r.sessions)
	for k, s := range r.sessions {
		if s.ID == "" {
			s.ID = k
		}
		if s.Linked != "" {
			r.sessions[s.Linked] = s
		}
	}
}

// commit keeps what read() did to the maps; rollback undoes it, so a batch
// the API did not take is read again from the same state.
func (r *winReader) commit() {
	r.saved = r.namedJSON()
	writeFileAtomic(statePath("activity.json"), r.saved, 0o600)
}

func (r *winReader) rollback() {
	if r.saved != nil {
		r.loadSessions(r.saved)
	}
}

func newActivityReader() activityReader {
	r := newWinReader()
	r.hasPS7 = channelExists(ps7Log)
	if b, err := os.ReadFile(statePath("activity.json")); err == nil {
		r.loadSessions(b)
		r.saved = b
	}
	return r
}

func (r *winReader) read(ctx context.Context, cursor string, limit int) ([]activityEvent, string, error) {
	var c winCursor
	c.parse(cursor)
	now := time.Now()
	since := now.Add(-activityMaxAge)
	if cursor == "" {
		since = now.Add(-activityFirstRead)
	}
	if r.saved == nil {
		r.saved = r.namedJSON()
	}
	var events []activityEvent
	size := 0
	read := func(ch string, ids []int, after *uint64) error {
		if len(events) >= limit {
			return nil
		}
		recs, err := evtQuery(ch, ids, *after, since, limit-len(events))
		if err == nil && len(recs) == 0 && *after > 0 && evtNewest(ch) < *after {
			// Fewer records than the cursor: the log was cleared. Start over.
			log.Printf("activity: the %s log was cleared; reading it from its start", ch)
			*after = 0
			recs, err = evtQuery(ch, ids, 0, since, limit-len(events))
		}
		for _, rec := range recs {
			if e, ok := r.handle(rec); ok {
				if !fitsBatch(len(events), &size, e) {
					return nil // this record is read again next time
				}
				events = append(events, e)
			}
			*after = rec.RecordID
		}
		return err
	}
	err := read(secLog, secIDs, &c.Sec)
	if err == nil {
		err = read(psLog, []int{4104}, &c.PS)
	}
	if err == nil && r.hasPS7 {
		err = read(ps7Log, []int{4104}, &c.PS7)
	}
	if err != nil {
		return nil, cursor, err
	}
	for pid, at := range r.pidAt {
		if now.Sub(at) > time.Hour {
			delete(r.pids, pid)
			delete(r.pidAt, pid)
		}
	}
	for pid, at := range r.lastPS {
		if now.Sub(at) > time.Hour {
			delete(r.lastPS, pid)
		}
	}
	for id, at := range r.unknown {
		if now.Sub(at) > time.Hour {
			delete(r.unknown, id)
		}
	}
	// A session whose sign-out was never read (the log wrapped, the host
	// crashed) does not stay for ever.
	for k, s := range r.sessions {
		if now.Sub(s.Seen) > activityMaxAge {
			delete(r.sessions, k)
		}
	}
	return events, c.String(), nil
}

func isPerson(user string) bool {
	u := strings.ToUpper(user)
	return user != "" && !strings.HasSuffix(user, "$") && u != "SYSTEM" && u != "LOCAL SERVICE" && u != "NETWORK SERVICE" && u != "ANONYMOUS LOGON" && u != "DWM-1" && !strings.HasPrefix(u, "DWM-") && !strings.HasPrefix(u, "UMFD-")
}

func sourceOf(ip string) string {
	if ip == "-" || ip == "::1" || ip == "127.0.0.1" {
		return ""
	}
	return ip
}

func failedReason(status, sub string) string {
	switch strings.ToLower(sub) {
	case "0xc000006a":
		return "bad password"
	case "0xc0000064":
		return "no such user"
	case "0xc0000234":
		return "locked out"
	case "0xc0000071":
		return "password expired"
	case "0xc0000072":
		return "account disabled"
	case "0xc000006f", "0xc0000070":
		return "not allowed now or from here"
	}
	return "status " + strings.ToLower(status)
}

// session finds the session a logon id belongs to (filtered or linked),
// asking LSA about one it never saw signed in (signed in before the agent,
// or before --activity).
func (r *winReader) session(logonID string) (*winSession, string) {
	if s, ok := r.sessions[logonID]; ok {
		return s, s.ID
	}
	if _, miss := r.unknown[logonID]; miss {
		return nil, ""
	}
	user, method, start, ok := lsaSession(logonID)
	if !ok || !isPerson(user) {
		r.unknown[logonID] = time.Now()
		return nil, ""
	}
	// The other UAC token of a session already known: same sign-in time.
	for k, s := range r.sessions {
		if k == s.ID && s.User == user && s.Method == method && s.Linked == "" && (start.Sub(s.Start)).Abs() <= 2*time.Second {
			s.Linked = logonID
			r.sessions[logonID] = s
			return s, s.ID
		}
	}
	s := &winSession{ID: logonID, User: user, Method: method, Start: start, Seen: time.Now()}
	r.sessions[logonID] = s
	return s, logonID
}

// handle turns one record into an event, keeping the maps up to date.
func (r *winReader) handle(rec evtRecord) (activityEvent, bool) {
	d := rec.Data
	e := activityEvent{At: rec.Time}
	switch {
	case rec.Log == secLog:
		e.Key = "sec:" + strconv.FormatUint(rec.RecordID, 10)
	case rec.Log == ps7Log:
		e.Key = "ps7:" + strconv.FormatUint(rec.RecordID, 10)
	default:
		e.Key = "ps:" + strconv.FormatUint(rec.RecordID, 10)
	}
	switch rec.ID {
	case 4624:
		method, ok := logonKinds[d["LogonType"]]
		if !ok || !isPerson(d["TargetUserName"]) {
			return e, false
		}
		id := d["TargetLogonId"]
		// UAC's other token of a sign-in a moment ago, in either order: the
		// same session, named after whichever came first; the full token
		// (ElevatedToken yes, %%1842) is the one whose processes are
		// elevations.
		for k, s := range r.sessions {
			if k == s.ID && s.User == d["TargetUserName"] && s.Method == method && s.Linked == "" && k != id && rec.Time.Sub(s.Seen) <= 2*time.Second && rec.Time.Sub(s.Seen) >= 0 {
				s.Linked = id
				if d["ElevatedToken"] == "%%1842" {
					s.Full = id
				} else if d["ElevatedToken"] == "%%1843" { // this one is filtered, so the first was full
					s.Full = k
				}
				r.sessions[id] = s
				return e, false
			}
		}
		s := &winSession{ID: id, User: d["TargetUserName"], Source: sourceOf(d["IpAddress"]), Method: method, Start: rec.Time, Seen: rec.Time}
		if d["ElevatedToken"] == "%%1842" {
			s.Full = id
		}
		r.sessions[id] = s
		e.Kind, e.User, e.Source, e.Method, e.Session = "login", s.User, s.Source, s.Method, id
	case 4625:
		if !isPerson(d["TargetUserName"]) {
			return e, false
		}
		e.Kind, e.User, e.Source = "failed_login", d["TargetUserName"], sourceOf(d["IpAddress"])
		e.Method = logonKinds[d["LogonType"]]
		if e.Method == "" && d["LogonType"] == "3" {
			e.Method = "network"
		}
		e.Detail = failedReason(d["Status"], d["SubStatus"])
	case 4634, 4647:
		s, id := r.sessionKnown(d["TargetLogonId"])
		if s == nil {
			return e, false
		}
		if id != d["TargetLogonId"] { // the other token going: the session stays until the named one does
			delete(r.sessions, d["TargetLogonId"])
			return e, false
		}
		for k, v := range r.sessions {
			if v == s {
				delete(r.sessions, k)
			}
		}
		e.Kind, e.User, e.Source, e.Method, e.Session = "logout", s.User, s.Source, s.Method, id
	case 4778, 4779:
		s, id := r.session(d["LogonID"])
		if s == nil {
			return e, false
		}
		s.Seen = rec.Time
		if src := sourceOf(d["ClientAddress"]); src != "" {
			s.Source = src
		}
		e.Kind = "session_reconnect"
		if rec.ID == 4779 {
			e.Kind = "session_disconnect"
		}
		e.User, e.Source, e.Session = s.User, s.Source, id
	case 4688:
		exe := strings.ToLower(filepath.Base(strings.ReplaceAll(d["NewProcessName"], `\`, `/`)))
		if noiseExes[exe] || exe == r.selfExe {
			return e, false
		}
		s, id := r.session(d["SubjectLogonId"])
		if s == nil {
			return e, false
		}
		s.Seen = rec.Time
		r.pids[strings.ToLower(d["NewProcessId"])] = d["SubjectLogonId"]
		r.pidAt[strings.ToLower(d["NewProcessId"])] = rec.Time
		if parent, _ := strconv.ParseUint(strings.TrimPrefix(strings.ToLower(d["ProcessId"]), "0x"), 16, 32); parent != 0 {
			if at, ok := r.lastPS[uint32(parent)]; ok && rec.Time.Sub(at).Abs() <= time.Second {
				return e, false // the same command, already sent from its 4104
			}
		}
		e.Kind = "command"
		// TokenElevationTypeFull (%%1937): an elevated process. Without the
		// token type (an older event version) the linked id says the same.
		if d["TokenElevationType"] == "%%1937" || (d["TokenElevationType"] == "" && s.Full != "" && d["SubjectLogonId"] == s.Full) {
			e.Kind = "elevation"
			s.Full = d["SubjectLogonId"]
		}
		e.User, e.Session, e.Detail = s.User, id, d["CommandLine"]
		if e.Detail == "" {
			e.Detail = d["NewProcessName"]
		}
	case 4104:
		text := strings.TrimSpace(d["ScriptBlockText"])
		if d["Path"] != "" || strings.ContainsAny(text, "\r\n") || len(text) >= 4000 || text == "" || text == "$global:?" || text == "prompt" {
			return e, false // a file, a block, or the host's own prompt-time blocks
		}
		logonID, ok := r.pids["0x"+strconv.FormatUint(uint64(rec.PID), 16)]
		if !ok {
			return e, false
		}
		s, id := r.session(logonID)
		if s == nil {
			return e, false
		}
		s.Seen = rec.Time
		r.lastPS[rec.PID] = rec.Time
		e.Kind, e.User, e.Session, e.Detail = "command", s.User, id, text
		if s.Full != "" && logonID == s.Full {
			e.Kind = "elevation"
		}
	default:
		return e, false
	}
	return e, true
}

// sessionKnown is session() without asking LSA: a logoff for a logon we
// never saw is nothing to report.
func (r *winReader) sessionKnown(logonID string) (*winSession, string) {
	if _, ok := r.sessions[logonID]; !ok {
		return nil, ""
	}
	return r.session(logonID)
}

// ---- LSA: who owns a logon id we never saw sign in --------------------------

var (
	secur32                 = windows.NewLazySystemDLL("secur32.dll")
	pLsaGetLogonSessionData = secur32.NewProc("LsaGetLogonSessionData")
	pLsaFreeReturnBuffer    = secur32.NewProc("LsaFreeReturnBuffer")
	lsaLookup               = func(id string) (string, string, time.Time, bool) { return lsaSessionData(id) }
)

type lsaUnicode struct {
	Length, MaximumLength uint16
	Buffer                *uint16
}

type lsaLogonSessionData struct {
	Size                  uint32
	LogonID               windows.LUID
	UserName              lsaUnicode
	LogonDomain           lsaUnicode
	AuthenticationPackage lsaUnicode
	LogonType             uint32
	Session               uint32
	Sid                   uintptr
	LogonTime             int64
	// more follows; not needed
}

func lsaSession(logonID string) (user, method string, start time.Time, ok bool) {
	return lsaLookup(logonID)
}

func lsaSessionData(logonID string) (string, string, time.Time, bool) {
	v, err := strconv.ParseUint(strings.TrimPrefix(strings.ToLower(logonID), "0x"), 16, 64)
	if err != nil {
		return "", "", time.Time{}, false
	}
	luid := windows.LUID{LowPart: uint32(v), HighPart: int32(v >> 32)}
	var data *lsaLogonSessionData
	st, _, _ := pLsaGetLogonSessionData.Call(uintptr(unsafe.Pointer(&luid)), uintptr(unsafe.Pointer(&data)))
	if st != 0 || data == nil {
		return "", "", time.Time{}, false
	}
	defer pLsaFreeReturnBuffer.Call(uintptr(unsafe.Pointer(data)))
	method, ok := logonKinds[strconv.Itoa(int(data.LogonType))]
	if !ok {
		return "", "", time.Time{}, false
	}
	user := windows.UTF16ToString(unsafe.Slice(data.UserName.Buffer, data.UserName.Length/2))
	// LogonTime is a FILETIME: 100 ns since 1601.
	start := time.Unix(0, (data.LogonTime-116444736000000000)*100)
	return user, method, start, true
}

// ---- Audit policy: install and the hourly check -----------------------------

// installActivityPolicy turns on what the Security log needs. Nothing is
// turned off by --no-activity: an admin's audit settings are not ours to
// take back.
func installActivityPolicy(cfgPath string) {
	c, err := loadConfig(cfgPath)
	if err != nil || !c.Activity {
		if err == nil {
			fmt.Println("activity: off (the audit policy, if set, is left as it is)")
		}
		return
	}
	for name, guid := range auditSubs {
		args := []string{"/set", "/subcategory:" + guid, "/success:enable"}
		if name == "Logon" {
			args = append(args, "/failure:enable")
		}
		if err := exec.Command("auditpol", args...).Run(); err != nil {
			fmt.Printf("activity: auditpol %s: %v\n", name, err)
		}
	}
	for _, kv := range []struct{ path, name string }{
		{`SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit`, "ProcessCreationIncludeCmdLine_Enabled"},
		{`SOFTWARE\Policies\Microsoft\Windows\PowerShell\ScriptBlockLogging`, "EnableScriptBlockLogging"},
		{`SOFTWARE\Policies\Microsoft\PowerShellCore\ScriptBlockLogging`, "EnableScriptBlockLogging"},
	} {
		k, _, err := registry.CreateKey(registry.LOCAL_MACHINE, kv.path, registry.SET_VALUE)
		if err == nil {
			k.SetDWordValue(kv.name, 1)
			k.Close()
		} else {
			fmt.Printf("activity: registry %s: %v\n", kv.path, err)
		}
	}
	fmt.Println("activity: on - audit policy set for sign-ins, sign-outs, process creation with command lines, and PowerShell script blocks")
	if out, err := exec.Command("wevtutil", "gl", "Security").Output(); err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "maxSize:") {
				if n, _ := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "maxSize:"))); n > 0 && n < 64<<20 {
					// Process creation and script blocks fill Windows' default 20 MB in
					// hours on a busy host, and the oldest entries go before the agent
					// reads them. Raised to 64 MB, never lowered: a bigger log an admin
					// set stays.
					if err := exec.Command("wevtutil", "sl", "Security", "/ms:67108864").Run(); err == nil {
						fmt.Printf("activity: the Security log held %d MB, raised to 64 MB so a day's events are read before it wraps\n", n>>20)
					} else {
						fmt.Printf("activity: the Security log holds %d MB; under 64 MB it may wrap before a day is read (wevtutil sl Security /ms:67108864): %v\n", n>>20, err)
					}
				}
			}
		}
	}
	if domain, _ := computerName(windows.ComputerNameDnsDomain); domain != "" {
		fmt.Println("activity: this host is in " + domain + " - Group Policy may overwrite these audit settings at its next refresh; the agent logs when it finds them off (agent/README.md, Activity)")
	}
}

// check is called by the loop once an hour.
func (r *winReader) check() {
	var off []string
	for name, guid := range auditSubs {
		out, err := exec.Command("auditpol", "/get", "/subcategory:"+guid, "/r").Output()
		if err != nil {
			return
		}
		if !strings.Contains(string(out), "Success") {
			off = append(off, name)
		}
	}
	msg := strings.Join(off, ", ")
	if msg != r.warned {
		if msg != "" {
			log.Printf("activity: audit policy off for %s - sign-ins or commands are not being recorded (Group Policy? re-run install --activity)", msg)
		} else if r.warned != "" {
			log.Printf("activity: audit policy back on")
		}
		r.warned = msg
	}
}
