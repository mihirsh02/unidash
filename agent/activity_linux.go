package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const activityHookPath = "/etc/profile.d/unidash-activity.sh"

// Every identifier the parser knows; journalctl ORs matches on one field.
var journalIdents = []string{"sshd", "sshd-session", "sudo", "su", "login", "unidash-cmd"}

// installActivityHook writes or removes the shell hook to match the config.
func installActivityHook(cfgPath string) error {
	c, err := loadConfig(cfgPath)
	if err != nil {
		return err
	}
	if !c.Activity {
		if os.Remove(activityHookPath) == nil {
			fmt.Println("activity: off; removed " + activityHookPath)
		}
		return nil
	}
	if err := os.WriteFile(activityHookPath, []byte(activityHook), 0o644); err != nil {
		return err
	}
	fmt.Println("activity: on - sign-ins, sudo and su from the journal; commands typed at a bash or zsh prompt via " + activityHookPath + " (takes effect at the next sign-in)")
	return nil
}

func newActivityReader() activityReader {
	if hasCmd("journalctl") && runQuiet("journalctl", "-q", "-n", "1", "--no-pager") == nil {
		return &journalReader{}
	}
	for _, p := range []string{"/var/log/auth.log", "/var/log/secure", "/var/log/messages"} {
		if _, err := os.Stat(p); err == nil {
			return &authLogReader{path: p}
		}
	}
	return &journalReader{} // and read errors every minute, logged once
}

// ---- journalctl ------------------------------------------------------------

type journalReader struct{}

// The cursor is journalctl's own __CURSOR of the last event sent.
func (r *journalReader) read(ctx context.Context, cursor string, limit int) ([]activityEvent, string, error) {
	// No -n: that would keep the NEWEST lines and skip past the oldest.
	// Everything after the cursor is read and cut to limit here, the
	// cursor stopping at the last line sent.
	args := []string{"-o", "json", "-q", "--no-pager"}
	if cursor == "" {
		args = append(args, "--since=-"+strconv.Itoa(int(activityFirstRead/time.Minute))+"min")
	} else {
		args = append(args, "--after-cursor="+cursor)
	}
	for _, id := range journalIdents {
		args = append(args, "SYSLOG_IDENTIFIER="+id)
	}
	out, err := exec.CommandContext(ctx, "journalctl", args...).Output()
	if err != nil {
		return nil, cursor, fmt.Errorf("journalctl: %w", err)
	}
	var events []activityEvent
	next := cursor
	floor := time.Now().Add(-activityMaxAge)
	size := 0
	for _, line := range bytes.Split(out, []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		if e, ok := parseJournalLine(line); ok && e.At.After(floor) {
			if !fitsBatch(len(events), &size, e) {
				break // the cursor stays on the last line taken
			}
			events = append(events, e)
		}
		if c := jsonField(line, "__CURSOR"); c != "" {
			next = c
		}
	}
	return events, next, nil
}

// jsonField pulls one string field without a full decode.
func jsonField(line []byte, name string) string {
	i := bytes.Index(line, []byte(`"`+name+`":"`))
	if i < 0 {
		return ""
	}
	rest := line[i+len(name)+4:]
	j := bytes.IndexByte(rest, '"')
	if j < 0 {
		return ""
	}
	return string(rest[:j])
}

// ---- auth.log / secure ---------------------------------------------------

type authLogReader struct{ path string }

// The cursor is "<inode>:<offset>"; a rotated file (new inode) starts over.
func (r *authLogReader) read(_ context.Context, cursor string, limit int) ([]activityEvent, string, error) {
	f, err := os.Open(r.path)
	if err != nil {
		return nil, cursor, err
	}
	defer f.Close()
	st, _ := f.Stat()
	inode := uint64(0)
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		inode = sys.Ino
	}
	var offset int64
	if parts := strings.Split(cursor, ":"); len(parts) == 2 {
		if ino, _ := strconv.ParseUint(parts[0], 10, 64); ino == inode {
			offset, _ = strconv.ParseInt(parts[1], 10, 64)
		}
	}
	if offset > st.Size() {
		offset = 0
	}
	f.Seek(offset, io.SeekStart)
	now := time.Now()
	floor := now.Add(-activityMaxAge)
	if cursor == "" {
		floor = now.Add(-activityFirstRead)
	}
	var events []activityEvent
	size := 0
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		lineStart := offset
		if e, ok := parseAuthLine(line, now); ok && e.At.After(floor) {
			if !fitsBatch(len(events), &size, e) {
				break
			}
			e.Key = fileKey(inode, lineStart)
			events = append(events, e)
		}
		offset += int64(len(sc.Bytes())) + 1
	}
	return events, strconv.FormatUint(inode, 10) + ":" + strconv.FormatInt(offset, 10), sc.Err()
}
