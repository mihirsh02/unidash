package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"strings"
	"testing"
)

func TestMetricsFormat(t *testing.T) {
	m := NewMetrics()
	m.Gauge("b_metric", L("name", `a"b\c`+"\n"), 1.5)
	m.Counter("a_total", nil, 3)
	m.Gauge("b_metric", L("name", "x"), 2)
	var sb strings.Builder
	m.WriteTo(&sb)
	want := "# TYPE a_total counter\na_total 3\n# TYPE b_metric gauge\nb_metric{name=\"a\\\"b\\\\c\\n\"} 1.5\nb_metric{name=\"x\"} 2\n"
	if sb.String() != want {
		t.Fatalf("got\n%s\nwant\n%s", sb.String(), want)
	}
}

func TestParseManifest(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	sign := func(b string) []byte {
		h := sha256.Sum256([]byte(b))
		s, _ := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, h[:])
		return s
	}
	sha := strings.Repeat("ab", 32)
	body := "serial 100\nchannel stable\nfile unidash_agent 2026.11.01 " + updatePlatform() + " unidash-agent-x " + sha + "\n" +
		"file unidash_agent 2026.10.19 linux unidash-agent.sh " + sha + "\n"

	serial, e, err := parseManifest([]byte(body), sign(body), &key.PublicKey, "stable")
	if err != nil || serial != 100 || e == nil || e.version != "2026.11.01" || e.name != "unidash-agent-x" {
		t.Fatalf("good manifest: %v %v %+v", err, serial, e)
	}
	if _, _, err := parseManifest([]byte(body+"x"), sign(body), &key.PublicKey, "stable"); err == nil {
		t.Fatal("tampered manifest accepted")
	}
	if _, _, err := parseManifest([]byte(body), sign(body), &key.PublicKey, "canary"); err == nil {
		t.Fatal("wrong channel accepted")
	}
	evil := strings.Replace(body, "unidash-agent-x", "../../etc/passwd", 1)
	if _, _, err := parseManifest([]byte(evil), sign(evil), &key.PublicKey, "stable"); err == nil {
		t.Fatal("path traversal in file name accepted")
	}
}
