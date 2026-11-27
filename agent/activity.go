package main

// Activity: who signed in to this host, what they ran, whether they were
// elevated, and when they left - read from the host's own log (the journal
// or auth log on Linux, the Security and PowerShell logs on Windows) and
// posted once a minute to UniDash's activity route with the agent key. The
// API dedupes on `key`, so a batch whose reply was lost is simply resent.
// Off unless "activity": true in agent.json.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	activityBatch  = 200
	activityMaxAge = 30 * 24 * time.Hour
	activityEvery  = 20 * time.Second // a sign-in is on the page within half a minute
	// nginx lets 256k through (deploy/compose/nginx.conf); a batch stops well short.
	activityMaxBytes = 200 << 10
)

// fitsBatch says whether one more event may join a batch of n events whose
// details so far add up to *size, and counts it in when it may.
func fitsBatch(n int, size *int, e activityEvent) bool {
	if n >= activityBatch || *size+len(e.Detail)+256 > activityMaxBytes {
		return false
	}
	*size += len(e.Detail) + 256
	return true
}

// How far back the first read goes; `unidash-agent activity N` widens it.
var activityFirstRead = 10 * time.Minute

// The API's caps (backend/app/activity.py CAPS); cut here so a long command
// line never fails the whole batch.
var activityCaps = map[string]int{"user": 128, "source": 128, "method": 32, "session": 64, "detail": 4000, "key": 128}

type activityEvent struct {
	At      time.Time `json:"at"`
	Kind    string    `json:"kind"`
	User    string    `json:"user,omitempty"`
	Source  string    `json:"source,omitempty"`
	Method  string    `json:"method,omitempty"`
	Session string    `json:"session,omitempty"`
	Detail  string    `json:"detail,omitempty"`
	Key     string    `json:"key"`
}

func clipTo(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[:n]
	for !utf8.ValidString(s) { // cut inside a multibyte rune: step back
		s = s[:len(s)-1]
	}
	return s
}

func (e *activityEvent) clip() {
	e.User = clipTo(e.User, activityCaps["user"])
	e.Source = clipTo(e.Source, activityCaps["source"])
	e.Method = clipTo(e.Method, activityCaps["method"])
	e.Session = clipTo(e.Session, activityCaps["session"])
	e.Detail = clipTo(e.Detail, activityCaps["detail"])
	e.Key = clipTo(e.Key, activityCaps["key"])
}

// activityReader reads what the host logged after `cursor` (its own format;
// "" means the first read, activityFirstRead back), at most limit events,
// and returns the cursor after the last one (cursor unchanged when none).
type activityReader interface {
	read(ctx context.Context, cursor string, limit int) (events []activityEvent, next string, err error)
}

// A reader that changes state while reading (Windows: its session map)
// commits it once the batch is accepted, or rolls it back so a resend
// produces the same events.
type activityCommitter interface {
	commit()
	rollback()
}

// postActivity sends one batch. advance says whether the cursor may move:
// yes on 2xx, and on a 4xx the API will never accept (resending cannot
// help); no on 401/404 (the key or the row - announce's problem), on 5xx
// and on a network error, where the batch waits for the next minute.
func (a *Agent) postActivity(ctx context.Context, events []activityEvent) (advance bool, err error) {
	for i := range events {
		events[i].clip()
	}
	body, _ := json.Marshal(map[string]any{"events": events})
	id := strings.TrimSpace(readFile(statePath("server.id")))
	key := strings.TrimSpace(readFile(statePath("agent.key")))
	req, err := http.NewRequestWithContext(ctx, "POST", a.cfg.APIURL+"/api/agent/servers/"+id+"/activity", bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-UniDash-Agent-Key", key)
	resp, err := a.client().Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	reply, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	switch {
	case resp.StatusCode < 300:
		return true, nil
	case resp.StatusCode == http.StatusUnauthorized, resp.StatusCode == http.StatusNotFound,
		resp.StatusCode == http.StatusRequestEntityTooLarge, resp.StatusCode == http.StatusTooManyRequests:
		return false, fmt.Errorf("HTTP %d: %s", resp.StatusCode, reply)
	case resp.StatusCode < 500:
		return true, fmt.Errorf("HTTP %d, batch of %d dropped: %s", resp.StatusCode, len(events), reply)
	}
	return false, fmt.Errorf("HTTP %d: %s", resp.StatusCode, reply)
}

// activityOnce reads and posts until the reader's cursor stops moving. A
// page can move the cursor without yielding an event (Windows: a page of
// records the filter dropped), so the cursor, not the count, says when to
// stop.
func (a *Agent) activityOnce(ctx context.Context, r activityReader) {
	cursor := strings.TrimSpace(readFile(statePath("activity.cursor")))
	c, _ := r.(activityCommitter)
	for {
		events, next, err := r.read(ctx, cursor, activityBatch)
		if err != nil {
			a.activityErr("read", err)
			if c != nil {
				c.rollback()
			}
			return
		}
		if next == cursor {
			if c != nil {
				c.commit()
			}
			return
		}
		advance := true
		if len(events) > 0 {
			advance, err = a.postActivity(ctx, events)
			if err != nil {
				a.activityErr("post", err)
			} else {
				if a.lastActivityErr != "" {
					log.Printf("activity: ok")
					a.lastActivityErr = ""
				}
				log.Printf("activity: %d event(s) sent", len(events))
			}
		}
		if !advance {
			if c != nil {
				c.rollback()
			}
			return
		}
		if c != nil {
			c.commit()
		}
		cursor = next
		writeFileAtomic(statePath("activity.cursor"), []byte(next), 0o600)
	}
}

// One line per distinct error, not one a minute.
func (a *Agent) activityErr(what string, err error) {
	msg := what + ": " + err.Error()
	if msg != a.lastActivityErr {
		log.Printf("activity %s", msg)
		a.lastActivityErr = msg
	}
}

func (a *Agent) activityLoop(ctx context.Context) {
	r := newActivityReader()
	ticks := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(activityEvery + rand.N(5*time.Second)):
		}
		if readFile(statePath("server.id")) == "" || readFile(statePath("agent.key")) == "" {
			continue // not enrolled yet; announce will get there
		}
		a.activityOnce(ctx, r)
		if ticks++; ticks%60 == 0 {
			if c, ok := r.(interface{ check() }); ok {
				c.check() // Windows: is the audit policy still what we need?
			}
		}
	}
}
