package main

import "testing"

// Each update step is written to the state dir and read back into the
// announcement, so the Agents tab can show it.
func TestUpdateReportRoundTrip(t *testing.T) {
	defer func(d string) { stateDir = d }(stateDir)
	stateDir = t.TempDir()
	if loadUpdateReport() != nil {
		t.Fatal("a fresh state dir has no report")
	}
	reportUpdate("failed", "2026.11.02.3", "did not stay up")
	r := loadUpdateReport()
	if r == nil || r.Status != "failed" || r.Version != "2026.11.02.3" || r.Detail != "did not stay up" || r.At.IsZero() {
		t.Fatalf("report read back wrong: %+v", r)
	}
	reportUpdate("ok", "2026.11.02.3", "")
	if r = loadUpdateReport(); r.Status != "ok" || r.Detail != "" {
		t.Fatalf("second report did not replace the first: %+v", r)
	}
}
