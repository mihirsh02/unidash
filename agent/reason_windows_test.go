package main

import (
	"errors"
	"testing"
)

func TestReasonLabelIsBounded(t *testing.T) {
	cases := map[string]string{
		"search: Exception occurred. (0x80240022) at 12:01": "0x80240022",
		"BMC timed out after 3012 ms":                       "BMC timed out after # ms",
	}
	for in, want := range cases {
		if got := reasonLabel(errors.New(in)); got != want {
			t.Errorf("reasonLabel(%q) = %q, want %q", in, got, want)
		}
	}
}
