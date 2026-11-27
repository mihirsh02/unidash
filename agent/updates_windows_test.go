package main

import "testing"

func TestKBOf(t *testing.T) {
	cases := map[string]string{
		"2026-10 Cumulative Update for Windows 11 Version 24H2 for x64-based Systems (KB5034123)": "KB5034123",
		"Windows Malicious Software Removal Tool x64 - v5.130 (KB890830)":                         "KB890830",
		"Intel - Net - 1.2.3.4": "",
	}
	for title, want := range cases {
		if got := kbOf(title); got != want {
			t.Errorf("kbOf(%q) = %q, want %q", title, got, want)
		}
	}
}
