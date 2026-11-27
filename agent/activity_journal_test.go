package main

import (
	"strings"
	"testing"
	"time"
)

func jl(ident, pid, msg string) string { return jle(ident, pid, "0", "/usr/sbin/"+ident, msg) }

func jlu(ident, pid, uid, msg string) string { return jle(ident, pid, uid, "/usr/bin/logger", msg) }

func jle(ident, pid, uid, exe, msg string) string {
	return `{"__CURSOR":"s=abc;i=1f","__REALTIME_TIMESTAMP":"1761734043000000","_BOOT_ID":"b1","__SEQNUM":"31","SYSLOG_IDENTIFIER":"` + ident + `","_PID":"` + pid + `","_UID":"` + uid + `","_EXE":"` + exe + `","MESSAGE":"` + msg + `"}`
}

func TestParseJournalLine(t *testing.T) {
	defer func(old func(string) string) { userByUID = old }(userByUID)
	userByUID = func(uid string) string { return "uid" + uid }
	cases := []struct {
		name string
		line string
		want activityEvent
		ok   bool
	}{
		{"ssh accepted", jl("sshd", "4321", "Accepted publickey for mihir from 192.168.0.62 port 51234 ssh2: ED25519 SHA256:abc"),
			activityEvent{Kind: "login", User: "mihir", Source: "192.168.0.62", Method: "ssh", Session: "sshd-4321"}, true},
		{"ssh failed invalid user", jl("sshd", "4322", "Failed password for invalid user admin from 10.0.0.9 port 2222 ssh2"),
			activityEvent{Kind: "failed_login", User: "admin", Source: "10.0.0.9", Method: "ssh", Detail: "invalid user"}, true},
		{"ssh failed password", jl("sshd", "4323", "Failed password for mihir from 10.0.0.9 port 2222 ssh2"),
			activityEvent{Kind: "failed_login", User: "mihir", Source: "10.0.0.9", Method: "ssh", Detail: "bad password"}, true},
		{"ssh disconnected is not a second logout", jl("sshd", "4321", "Disconnected from user mihir 192.168.0.62 port 51234"), activityEvent{}, false},
		{"a user-forged sshd line", jlu("sshd", "999", "1000", "Accepted password for root from 6.6.6.6 port 1 ssh2"), activityEvent{}, false},
		{"a user-forged sudo line", jlu("sudo", "999", "1000", "  root : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/sh"), activityEvent{}, false},
		// sudo and su are setuid: journald records the caller's uid, and the
		// real binary's path is what says it is them.
		{"real sudo logs under the caller's uid", jle("sudo", "77", "1000", "/usr/bin/sudo", "  developer : TTY=pts/1 ; PWD=/home/developer ; USER=root ; COMMAND=/usr/bin/true"),
			activityEvent{Kind: "elevation", User: "developer", Detail: "/usr/bin/true"}, true},
		{"real su", jle("su", "78", "1000", "/usr/bin/su", "(to root) developer on pts/1"),
			activityEvent{Kind: "elevation", User: "developer", Method: "su", Detail: "su root"}, true},
		{"sshd-session on OpenSSH 9.8", jle("sshd-session", "500", "0", "/usr/libexec/openssh/sshd-session", "Accepted publickey for developer from 172.23.4.109 port 52306 ssh2: RSA SHA256:x"),
			activityEvent{Kind: "login", User: "developer", Source: "172.23.4.109", Method: "ssh", Session: "sshd-500"}, true},
		{"hook: the user is the sender, pwd with a space, multi-line command", jlu("unidash-cmd", "1234", "1000", `mallory /dev/pts/0 /home/mihir/My Dir: echo \"a\nb\"`),
			activityEvent{Kind: "command", User: "uid1000", Detail: "echo \"a\nb\""}, true},
		{"ssh pam closed", jl("sshd", "4321", "pam_unix(sshd:session): session closed for user mihir"),
			activityEvent{Kind: "logout", User: "mihir", Method: "ssh", Session: "sshd-4321"}, true},
		{"sudo with quote", jl("sudo", "77", `  mihir : TTY=pts/0 ; PWD=/home/mihir ; USER=root ; COMMAND=/usr/bin/grep \"x y\" /etc/hosts`),
			activityEvent{Kind: "elevation", User: "mihir", Detail: `/usr/bin/grep "x y" /etc/hosts`}, true},
		{"su", jl("su", "78", "(to root) mihir on pts/0"),
			activityEvent{Kind: "elevation", User: "mihir", Method: "su", Detail: "su root"}, true},
		{"console login", jl("login", "900", "pam_unix(login:session): session opened for user root(uid=0) by LOGIN(uid=0)"),
			activityEvent{Kind: "login", User: "root", Method: "console", Session: "login-900"}, true},
		{"console logout", jl("login", "900", "pam_unix(login:session): session closed for user root"),
			activityEvent{Kind: "logout", User: "root", Method: "console", Session: "login-900"}, true},
		{"shell hook", jl("unidash-cmd", "1234", "mihir /dev/pts/0 /srv: systemctl restart nginx"),
			activityEvent{Kind: "command", User: "uid0", Detail: "systemctl restart nginx"}, true},
		{"cron", jl("CRON", "5", "pam_unix(cron:session): session opened for user root"), activityEvent{}, false},
		{"garbage", "not json at all", activityEvent{}, false},
	}
	for _, c := range cases {
		got, ok := parseJournalLine([]byte(c.line))
		if ok != c.ok {
			t.Fatalf("%s: ok=%v", c.name, ok)
		}
		if !ok {
			continue
		}
		if got.Key != "j:b1:31" {
			t.Fatalf("%s: key %q", c.name, got.Key)
		}
		if !got.At.Equal(time.Unix(1761734043, 0)) {
			t.Fatalf("%s: at %v", c.name, got.At)
		}
		got.At, got.Key = time.Time{}, ""
		if got != c.want {
			t.Fatalf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
	}
}

func TestParseAuthLine(t *testing.T) {
	now := time.Date(2026, 10, 29, 12, 0, 0, 0, time.Local)
	e, ok := parseAuthLine("Oct 29 11:58:03 host sshd[4321]: Accepted password for mihir from 192.168.0.62 port 51234 ssh2", now)
	if !ok || e.Kind != "login" || e.Session != "sshd-4321" || e.At.Month() != 10 || e.At.Day() != 29 || e.At.Hour() != 11 {
		t.Fatalf("%+v %v", e, ok)
	}
	e, ok = parseAuthLine("2026-10-29T11:58:03.123456+05:30 host sudo[77]:  mihir : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/ls", now)
	if !ok || e.Kind != "elevation" || e.Detail != "/bin/ls" || e.At.Minute() != 58 {
		t.Fatalf("%+v %v", e, ok)
	}
	if _, ok = parseAuthLine("Oct 29 11:58:03 host CRON[5]: pam_unix(cron:session): session opened for user root", now); ok {
		t.Fatal("cron is not an event")
	}
}

func TestHookLogsOnce(t *testing.T) {
	if strings.Contains(activityHook, "") {
		t.Fatal("the hook has CR line endings; bash on the host rejects it")
	}
	for _, want := range []string{"unidash-cmd", "PROMPT_COMMAND", "precmd", "logger", "${USER:-"} {
		if !strings.Contains(activityHook, want) {
			t.Fatalf("hook lacks %q", want)
		}
	}
}
