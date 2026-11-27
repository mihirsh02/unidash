package main

import "testing"

func TestParseSDR(t *testing.T) {
	// A full record for "CPU1 Temp": BMC-owned (0x20), sensor 0x30, type
	// temperature, °C, two's complement, M=1 B=0, no exponents.
	r := make([]byte, 48+9)
	r[3], r[4], r[5], r[7], r[12], r[20], r[21], r[24] = 0x01, byte(len(r)-5), 0x20, 0x30, 0x01, 0x80, 1, 1
	r[47] = 0xC0 | 9
	copy(r[48:], "CPU1 Temp")
	s, ok := parseSDR(r)
	if !ok || s.name != "CPU1 Temp" || s.number != 0x30 || s.convert(45) != 45 || s.convert(0xF6) != -10 {
		t.Fatalf("got %+v %v, %v %v", s, ok, s.convert(45), s.convert(0xF6))
	}
	// M=5, Rexp=-1: 0.5 °C steps.
	r[24], r[29] = 5, 0xF0
	if s, _ = parseSDR(r); s.convert(90) != 45 {
		t.Fatalf("scaled: %v", s.convert(90))
	}
	r[21] = 2 // °F: skipped
	if _, ok := parseSDR(r); ok {
		t.Fatal("non-celsius sensor accepted")
	}
}
