package main

import (
	"testing"
	"time"
)

func TestOfferSpread(t *testing.T) {
	for in, want := range map[time.Duration]time.Duration{
		0:                10 * time.Minute, // an older UniDash says nothing
		5 * time.Second:  30 * time.Second,
		45 * time.Second: 45 * time.Second,
		time.Hour:        10 * time.Minute,
	} {
		if got := offerSpread(in); got != want {
			t.Errorf("offerSpread(%v) = %v, want %v", in, got, want)
		}
	}
}
