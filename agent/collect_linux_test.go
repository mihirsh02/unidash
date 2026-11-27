package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCPUPressureIsTheSomeTotalInSeconds(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "pressure"), 0o755)
	os.WriteFile(filepath.Join(dir, "pressure", "cpu"), []byte(
		"some avg10=1.00 avg60=0.50 avg300=0.10 total=2500000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"), 0o644)
	old := procfs
	procfs = dir
	defer func() { procfs = old }()

	m := NewMetrics()
	collectCPUPressure(m)
	var out bytes.Buffer
	m.WriteTo(&out)
	if !strings.Contains(out.String(), "node_pressure_cpu_waiting_seconds_total 2.5") {
		t.Fatalf("want 2.5 s from the some line, got:\n%s", out.String())
	}

	// A kernel without PSI: nothing, and no error.
	procfs = t.TempDir()
	m = NewMetrics()
	collectCPUPressure(m)
	out.Reset()
	m.WriteTo(&out)
	if strings.Contains(out.String(), "pressure") {
		t.Fatalf("no file, no metric; got:\n%s", out.String())
	}
}
