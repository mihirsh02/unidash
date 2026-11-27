package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestActivityClip(t *testing.T) {
	e := activityEvent{Detail: strings.Repeat("x", 4001), Key: strings.Repeat("k", 129), Method: strings.Repeat("m", 33)}
	e.clip()
	if len(e.Detail) != 4000 || len(e.Key) != 128 || len(e.Method) != 32 {
		t.Fatalf("not clipped: detail %d key %d method %d", len(e.Detail), len(e.Key), len(e.Method))
	}
}

func testAgent(t *testing.T, srv *httptest.Server) *Agent {
	t.Helper()
	dir := t.TempDir()
	stateDir = dir
	os.WriteFile(filepath.Join(dir, "server.id"), []byte("srv-1"), 0o600)
	os.WriteFile(filepath.Join(dir, "agent.key"), []byte("k-secret"), 0o600)
	return &Agent{cfg: &Config{APIURL: srv.URL, Activity: true}}
}

func TestPostActivityStatuses(t *testing.T) {
	var gotPath, gotKey string
	var gotBody []byte
	status := 200
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotKey = r.URL.Path, r.Header.Get("X-UniDash-Agent-Key")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(status)
		w.Write([]byte(`{"stored":1}`))
	}))
	defer srv.Close()
	a := testAgent(t, srv)
	ev := []activityEvent{{At: time.Date(2026, 10, 29, 16, 14, 3, 0, time.UTC), Kind: "login", User: "u", Key: "k1"}}

	for _, c := range []struct {
		status  int
		advance bool
		err     bool
	}{{200, true, false}, {401, false, true}, {404, false, true}, {422, true, true}, {413, false, true}, {429, false, true}, {503, false, true}} {
		status = c.status
		adv, err := a.postActivity(context.Background(), ev)
		if adv != c.advance || (err != nil) != c.err {
			t.Fatalf("status %d: advance %v err %v", c.status, adv, err)
		}
	}
	if gotPath != "/api/agent/servers/srv-1/activity" || gotKey != "k-secret" {
		t.Fatalf("path %q key %q", gotPath, gotKey)
	}
	var body struct{ Events []map[string]any }
	if err := json.Unmarshal(gotBody, &body); err != nil || len(body.Events) != 1 {
		t.Fatalf("body %s: %v", gotBody, err)
	}
	if body.Events[0]["at"] != "2026-10-29T16:14:03Z" || body.Events[0]["kind"] != "login" {
		t.Fatalf("event %v", body.Events[0])
	}
}

type fakeReader struct{ events []activityEvent }

func (f *fakeReader) read(_ context.Context, cursor string, limit int) ([]activityEvent, string, error) {
	start := 0
	if cursor != "" {
		start = int(atof(cursor))
	}
	end := min(start+limit, len(f.events))
	if start >= end {
		return nil, cursor, nil
	}
	return f.events[start:end], strconv.Itoa(end), nil
}

func TestActivityLoopCapsAndAdvances(t *testing.T) {
	var sizes []int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Events []activityEvent }
		json.NewDecoder(r.Body).Decode(&body)
		sizes = append(sizes, len(body.Events))
		w.Write([]byte(`{"stored":1}`))
	}))
	defer srv.Close()
	a := testAgent(t, srv)
	r := &fakeReader{}
	for i := 0; i < 450; i++ {
		r.events = append(r.events, activityEvent{Kind: "command", Key: strconv.Itoa(i)})
	}
	a.activityOnce(context.Background(), r)
	if len(sizes) != 3 || sizes[0] != 200 || sizes[1] != 200 || sizes[2] != 50 {
		t.Fatalf("batches %v", sizes)
	}
	if c := readFile(statePath("activity.cursor")); c != "450" {
		t.Fatalf("cursor %q", c)
	}
}

type page struct {
	events []activityEvent
	next   string
}

// A reader whose page held only records the filter dropped still moved its
// cursor; the loop keeps that and reads on until nothing moves.
type pagedReader struct{ pages []page }

func (p *pagedReader) read(_ context.Context, cursor string, _ int) ([]activityEvent, string, error) {
	for _, pg := range p.pages {
		if pg.next > cursor {
			return pg.events, pg.next, nil
		}
	}
	return nil, cursor, nil
}

func TestActivityLoopSavesCursorWithoutEvents(t *testing.T) {
	posts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { posts++; w.Write([]byte(`{"stored":1}`)) }))
	defer srv.Close()
	a := testAgent(t, srv)
	r := &pagedReader{pages: []page{{nil, "1"}, {[]activityEvent{{Kind: "login", Key: "k"}}, "2"}, {nil, "3"}}}
	a.activityOnce(context.Background(), r)
	if c := readFile(statePath("activity.cursor")); c != "3" || posts != 1 {
		t.Fatalf("cursor %q posts %d", c, posts)
	}
}

func TestFitsBatch(t *testing.T) {
	size := 0
	big := activityEvent{Detail: strings.Repeat("x", 4000)}
	n := 0
	for fitsBatch(n, &size, big) {
		n++
	}
	if n < 40 || n > 60 { // ~200 KB of 4 KB details, under nginx's 256k body limit
		t.Fatalf("%d events fit", n)
	}
	size = 0
	if !fitsBatch(0, &size, big) || fitsBatch(activityBatch, &size, activityEvent{}) {
		t.Fatal("count cap")
	}
}
