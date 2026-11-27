package main

// Linux activity: what sshd, sudo, su, login and the shell hook (unidash-cmd,
// unidash-activity.sh) write to the journal or the auth log, as events. Pure
// parsing, so it is tested on any OS; the reading is activity_linux.go.

import (
	_ "embed"
	"encoding/json"
	"os/user"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed unidash-activity.sh
var activityHookRaw string

// A checkout on Windows may give the file CR LF endings; bash rejects those.
var activityHook = strings.ReplaceAll(activityHookRaw, "\r\n", "\n")

var (
	reAccepted  = regexp.MustCompile(`^Accepted (\S+) for (\S+) from (\S+) port`)
	reFailed    = regexp.MustCompile(`^Failed (\S+) for (invalid user )?(\S+) from (\S+)`)
	reInvalid   = regexp.MustCompile(`^Invalid user (\S+) from (\S+)`)
	rePamOpened = regexp.MustCompile(`^pam_unix\((\w+):session\): session opened for user ([^\s(]+)`)
	rePamClosed = regexp.MustCompile(`^pam_unix\((\w+):session\): session closed for user (\S+)`)
	reSudo      = regexp.MustCompile(`^\s*(\S+) : .*COMMAND=(.*)$`)
	reSu        = regexp.MustCompile(`^\(to (\S+)\) (\S+) on `)
	// user tty pwd: line - the pwd may hold spaces, the line newlines.
	reHook = regexp.MustCompile(`(?s)^(\S+) (\S+) (.*?): (.*)$`)
	// "Oct 29 11:58:03 host ident[pid]: msg" or "2026-10-29T11:58:03.123456+05:30 host ident[pid]: msg"
	reSyslog = regexp.MustCompile(`^(\S+(?: +\d+ [\d:]+)?) \S+ ([\w./-]+)(?:\[(\d+)\])?: (.*)$`)
)

// activityFromMessage turns one log line (ident, pid, message) into an event.
func activityFromMessage(ident, pid, msg string) (activityEvent, bool) {
	e := activityEvent{}
	switch ident {
	case "sshd", "sshd-session":
		e.Method = "ssh"
		if m := reAccepted.FindStringSubmatch(msg); m != nil {
			e.Kind, e.User, e.Source, e.Session = "login", m[2], m[3], "sshd-"+pid
		} else if m := reFailed.FindStringSubmatch(msg); m != nil {
			e.Kind, e.User, e.Source = "failed_login", m[3], m[4]
			e.Detail = "bad " + m[1]
			if m[2] != "" {
				e.Detail = "invalid user"
			}
		} else if m := reInvalid.FindStringSubmatch(msg); m != nil {
			e.Kind, e.User, e.Source, e.Detail = "failed_login", m[1], m[2], "invalid user"
		} else if m := rePamClosed.FindStringSubmatch(msg); m != nil {
			// "Disconnected from user" is not read: PAM's "session closed"
			// always follows, and one sign-out per session is enough.
			e.Kind, e.User, e.Session = "logout", m[2], "sshd-"+pid
		} else {
			return e, false
		}
	case "login":
		e.Method = "console"
		if m := rePamOpened.FindStringSubmatch(msg); m != nil {
			e.Kind, e.User, e.Session = "login", m[2], "login-"+pid
		} else if m := rePamClosed.FindStringSubmatch(msg); m != nil {
			e.Kind, e.User, e.Session = "logout", m[2], "login-"+pid
		} else {
			return e, false
		}
	case "sudo":
		m := reSudo.FindStringSubmatch(msg)
		if m == nil {
			return e, false
		}
		e.Kind, e.User, e.Detail = "elevation", m[1], m[2]
	case "su":
		m := reSu.FindStringSubmatch(msg)
		if m == nil {
			return e, false
		}
		e.Kind, e.User, e.Method, e.Detail = "elevation", m[2], "su", "su "+m[1]
	case "unidash-cmd":
		m := reHook.FindStringSubmatch(msg)
		if m == nil {
			return e, false
		}
		e.Kind, e.User, e.Detail = "command", m[1], m[4]
	default:
		return e, false
	}
	return e, true
}

// userByUID names a uid; the hook's sender is trusted over what it typed.
var userByUID = func(uid string) string {
	if u, err := user.LookupId(uid); err == nil {
		return u.Username
	}
	return ""
}

// trustedExe is the binary each identifier must come from (_EXE, which
// journald reads from /proc and nobody can set): the identifier itself is
// whatever the sender chose. sudo and su are setuid, so their _UID is the
// caller's; sshd's lines may also come from an older journald without _EXE,
// where uid 0 has to do.
var trustedExe = map[string][]string{
	"sshd":         {"sshd", "sshd-session"},
	"sshd-session": {"sshd-session", "sshd"},
	"sudo":         {"sudo"},
	"su":           {"su"},
	"login":        {"login"},
}

func trusted(ident, exe, uid string) bool {
	want, ok := trustedExe[ident]
	if !ok {
		return false
	}
	if exe == "" {
		return uid == "0" || uid == ""
	}
	base := exe[strings.LastIndex(exe, "/")+1:]
	for _, w := range want {
		if base == w {
			return true
		}
	}
	return false
}

// parseJournalLine reads one `journalctl -o json` object. sshd, sudo, su and
// login lines count only from their own binaries (trusted), and a hook
// line's user is its sender.
func parseJournalLine(b []byte) (activityEvent, bool) {
	var j struct {
		Message   json.RawMessage `json:"MESSAGE"`
		Ident     string          `json:"SYSLOG_IDENTIFIER"`
		PID       string          `json:"_PID"`
		UID       string          `json:"_UID"`
		Exe       string          `json:"_EXE"`
		Realtime  string          `json:"__REALTIME_TIMESTAMP"`
		BootID    string          `json:"_BOOT_ID"`
		Seq       string          `json:"__SEQNUM"`
		Cursor    string          `json:"__CURSOR"`
		SyslogPID string          `json:"SYSLOG_PID"`
	}
	if json.Unmarshal(b, &j) != nil {
		return activityEvent{}, false
	}
	var msg string
	if json.Unmarshal(j.Message, &msg) != nil {
		// A non-UTF-8 message comes as a byte array; not ours.
		return activityEvent{}, false
	}
	pid := j.SyslogPID
	if pid == "" {
		pid = j.PID
	}
	if j.Ident != "unidash-cmd" && !trusted(j.Ident, j.Exe, j.UID) {
		return activityEvent{}, false
	}
	e, ok := activityFromMessage(j.Ident, pid, msg)
	if !ok {
		return e, false
	}
	if j.Ident == "unidash-cmd" && j.UID != "" {
		if u := userByUID(j.UID); u != "" {
			e.User = u
		}
	}
	us, _ := strconv.ParseInt(j.Realtime, 10, 64)
	e.At = time.UnixMicro(us)
	e.Key = "j:" + j.BootID + ":" + j.Seq
	if j.Seq == "" { // an old journalctl without __SEQNUM: the cursor itself, clipped
		e.Key = "j:" + j.Cursor
	}
	return e, true
}

// parseAuthLine reads one syslog-format line from auth.log or secure. The
// time has no year in the traditional format; it is the latest one not
// after now.
func parseAuthLine(line string, now time.Time) (activityEvent, bool) {
	m := reSyslog.FindStringSubmatch(line)
	if m == nil {
		return activityEvent{}, false
	}
	e, ok := activityFromMessage(m[2], m[3], m[4])
	if !ok {
		return e, false
	}
	if t, err := time.Parse(time.RFC3339Nano, m[1]); err == nil {
		e.At = t
	} else if t, err := time.ParseInLocation("Jan _2 15:04:05", m[1], now.Location()); err == nil {
		t = t.AddDate(now.Year(), 0, 0)
		if t.After(now.Add(24 * time.Hour)) {
			t = t.AddDate(-1, 0, 0)
		}
		e.At = t
	} else {
		return e, false
	}
	return e, true
}

// Used by the file reader's key.
func fileKey(inode uint64, offset int64) string {
	return "f:" + strconv.FormatUint(inode, 10) + ":" + strconv.FormatInt(offset, 10)
}
