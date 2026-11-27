package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const heartbeat = 5 * time.Minute

var (
	versionRe = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$`)
	sha256Re  = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// ---- helpers shared by the collectors --------------------------------------

func readFile(p string) string {
	b, _ := os.ReadFile(p)
	return strings.TrimSpace(string(b))
}

func atof(s string) float64 { f, _ := strconv.ParseFloat(s, 64); return f }

func hasCmd(name string) bool { _, err := exec.LookPath(name); return err == nil }

func runOutput(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	return string(out), err
}

func runQuiet(name string, args ...string) error { _, err := runOutput(name, args...); return err }

// collectNvidiaSMI reads NVIDIA GPUs, which have no OS sensor interface of
// their own. Memory temperature exists on data-centre cards only.
// Looked up once: searching PATH on every scrape cost more than the rest of
// the temperature collector. A driver installed later is seen after a restart.
var hasNvidiaSMI = sync.OnceValue(func() bool { return hasCmd("nvidia-smi") })

func collectNvidiaSMI(m *Metrics) {
	if !hasNvidiaSMI() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "nvidia-smi", "--query-gpu=index,name,temperature.gpu,temperature.memory",
		"--format=csv,noheader,nounits").Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		fs := strings.Split(line, ",")
		if len(fs) < 4 {
			continue
		}
		name := strings.TrimSpace(fs[1])
		if t, err := strconv.ParseFloat(strings.TrimSpace(fs[2]), 64); err == nil {
			emitTemp(m, "gpu", name, "", t)
		}
		if t, err := strconv.ParseFloat(strings.TrimSpace(fs[3]), 64); err == nil {
			emitTemp(m, "gpu", name+" memory", "", t)
		}
	}
}

// routableAddresses returns the IPv4 addresses of interfaces that carry the
// default route — the ones another machine can reach us on.
func routableAddresses() []string {
	var out []string
	seen := map[string]bool{}
	ifs, _ := net.Interfaces()
	for _, ifc := range ifs {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 || !hasDefaultRoute(ifc.Name, ifc.Index) {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipn.IP.To4()
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || seen[ip.String()] {
				continue
			}
			seen[ip.String()] = true
			out = append(out, ip.String())
		}
	}
	if len(out) > 16 {
		out = out[:16]
	}
	return out
}

// ---- HTTP client to UniDash -------------------------------------------------

func (a *Agent) client() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if a.cfg.CACert != "" {
		if pem, err := os.ReadFile(a.cfg.CACert); err == nil {
			// Beside the system's roots, not instead: UniDash may move to a
			// public certificate (Let's Encrypt) and agents must not break.
			pool, err := x509.SystemCertPool()
			if err != nil || pool == nil {
				pool = x509.NewCertPool()
			}
			pool.AppendCertsFromPEM(pem)
			tr.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
		}
	}
	return &http.Client{
		Transport: tr,
		Timeout:   30 * time.Second,
		// A redirect drops the POST body; the site must be addressed by its
		// canonical name, so say so rather than follow.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// Overridable for tests.
var stateDir = defaultStateDir

func statePath(name string) string { return filepath.Join(stateDir, name) }

// ---- Announce ----------------------------------------------------------------

type announcement struct {
	Serial       string   `json:"serial"`
	Hostname     string   `json:"hostname"`
	OS           string   `json:"os"`
	Addresses    []string `json:"addresses"`
	Port         int      `json:"port"`
	AgentVersion string   `json:"agent_version"`
	Watcher      bool     `json:"watcher"`
	Platform     string   `json:"platform,omitempty"`
	HostSerial   string   `json:"host_serial,omitempty"`
	// Where this agent's update stands (update.go reportUpdate). The loop
	// announces whenever the payload changes, so each step reaches UniDash
	// within half a minute.
	Update *updateReport `json:"update,omitempty"`
}

type announceResult struct {
	Server struct {
		ID json.RawMessage `json:"id"`
	} `json:"server"`
	AgentKey *string `json:"agent_key"`
	Update   *struct {
		Version string `json:"version"`
		SHA256  string `json:"sha256"`
		Spread  int    `json:"spread"` // seconds to spread the start over; 0 from an older UniDash
	} `json:"update"`
	Detail any `json:"detail"`
}

func (a *Agent) announceLoop(ctx context.Context) {
	var lastPayload []byte
	var lastSent time.Time
	wait, failures := 30*time.Second, 0
	for {
		if p := a.buildAnnouncement(); p != nil {
			if !bytes.Equal(p, lastPayload) || time.Since(lastSent) >= heartbeat {
				if err := a.announce(ctx, p); err != nil {
					// Back off 30 s, 1, 2, 4 min, then every 5: a refused key
					// will not fix itself, and failures count against the
					// server's per-address throttle.
					failures++
					wait = min(30*time.Second<<min(failures-1, 4), heartbeat) // capped shift: no overflow
					log.Printf("announce: %v (retry in %s)", err, wait)
					writeFileAtomic(statePath("announce.status"), []byte("error: "+err.Error()), 0o600)
				} else {
					if failures > 0 || lastSent.IsZero() {
						log.Printf("announce: ok")
					}
					writeFileAtomic(statePath("announce.status"), []byte("ok"), 0o600)
					lastPayload, lastSent = p, time.Now()
					wait, failures = 30*time.Second, 0
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (a *Agent) buildAnnouncement() []byte {
	addrs := routableAddresses()
	serial := hostSerial()
	if len(addrs) == 0 || serial == "" {
		return nil
	}
	if len(serial) > 128 {
		serial = serial[:128]
	}
	p := announcement{
		Serial: serial, Hostname: hostName(), OS: osName, Addresses: addrs,
		Port: a.cfg.Port, AgentVersion: version, Watcher: a.cfg.WatchWebhook != "",
	}
	p.Platform, p.HostSerial = platform()
	p.Update = loadUpdateReport()
	b, _ := json.Marshal(p)
	return b
}

func (a *Agent) announce(ctx context.Context, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(a.cfg.APIURL, "/")+"/api/agent/announce", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	key := readFile(statePath("agent.key"))
	if key != "" {
		req.Header.Set("X-UniDash-Agent-Key", key)
	}
	a.cfgMu.Lock()
	code := a.cfg.EnrollCode
	a.cfgMu.Unlock()
	if code != "" {
		req.Header.Set("Authorization", "Bearer "+code)
	}
	resp, err := a.client().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var res announceResult
	_ = json.Unmarshal(body, &res)
	detail := fmt.Sprint(res.Detail)

	switch {
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return fmt.Errorf("redirected to %s: set api_url to the site's canonical address", resp.Header.Get("Location"))
	case resp.StatusCode == http.StatusUnauthorized && strings.Contains(detail, "enrolment code"):
		// Spent or expired: drop it so we stop presenting it.
		a.setEnrollCode("")
		return fmt.Errorf("enrolment code refused: %s", detail)
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, detail)
	}

	// The server's id, for the routes that name it (activity uploads).
	var id any
	if json.Unmarshal(res.Server.ID, &id) == nil && id != nil {
		if s := strings.Trim(fmt.Sprint(id), " "); s != "" && readFile(statePath("server.id")) != s {
			writeFileAtomic(statePath("server.id"), []byte(s), 0o600)
		}
	}
	if res.AgentKey != nil && *res.AgentKey != "" && *res.AgentKey != key {
		if err := writeFileAtomic(statePath("agent.key"), []byte(*res.AgentKey), 0o600); err != nil {
			return fmt.Errorf("saving agent key: %w", err)
		}
		key = *res.AgentKey
	}
	if key != "" && code != "" {
		a.setEnrollCode("") // the key replaces it
	}
	if u := res.Update; u != nil && versionRe.MatchString(u.Version) && sha256Re.MatchString(u.SHA256) && u.Version != version {
		a.requestUpdate(u.Version, time.Duration(u.Spread)*time.Second)
	}
	return nil
}

func (a *Agent) setEnrollCode(code string) {
	a.cfgMu.Lock()
	defer a.cfgMu.Unlock()
	a.cfg.EnrollCode = code
	if err := a.cfg.save(); err != nil {
		log.Printf("saving config: %v", err)
	}
}

// ---- Outside watcher -------------------------------------------------------

// watchLoop checks UniDash's health from outside it and tells a Cliq channel
// when it stops answering (after 3 failures) and when it recovers.
func (a *Agent) watchLoop(ctx context.Context) {
	failures := 0
	var since time.Time
	alerted := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(55*time.Second + rand.N(5*time.Second)):
		}
		if len(routableAddresses()) == 0 {
			continue // we are the one that is offline
		}
		reason := a.healthProblem(ctx)
		switch {
		case reason == "":
			if alerted {
				a.notify(ctx, "✅ UniDash is answering again", fmt.Sprintf("UniDash is answering again from %s. It was not for %s, since %s.",
					hostName(), time.Since(since).Round(time.Minute), since.Format("2006-01-02 15:04 MST")))
			}
			failures, alerted = 0, false
		default:
			if failures == 0 {
				since = time.Now()
			}
			failures++
			if failures >= 3 && !alerted {
				alerted = a.notify(ctx, "🔴 UniDash is not answering", fmt.Sprintf("UniDash is not answering from %s since %s: %s",
					hostName(), since.Format("2006-01-02 15:04 MST"), reason))
			}
		}
	}
}

func (a *Agent) healthProblem(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(a.cfg.APIURL, "/")+"/api/health", nil)
	resp, err := a.client().Do(req)
	if err != nil {
		return "no answer"
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Sprintf("HTTP %d", resp.StatusCode)
	}
	var h struct {
		Status            string `json:"status"`
		TargetsWritable   *bool  `json:"targets_writable"`
		InventoryReadable *bool  `json:"inventory_readable"`
		Prometheus        string `json:"prometheus"`
		Database          struct {
			Configured, Reachable bool
		} `json:"database"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&h) != nil {
		return "unreadable health answer"
	}
	if h.Status == "ok" {
		return ""
	}
	var why []string
	if h.Prometheus == "unreachable" {
		why = append(why, "Prometheus unreachable")
	}
	if h.Database.Configured && !h.Database.Reachable {
		why = append(why, "database unreachable")
	}
	if h.TargetsWritable != nil && !*h.TargetsWritable {
		why = append(why, "targets not writable")
	}
	if h.InventoryReadable != nil && !*h.InventoryReadable {
		why = append(why, "inventory not readable")
	}
	if len(why) == 0 {
		return "status " + h.Status
	}
	return strings.Join(why, ", ")
}

// notify posts to the Cliq webhook. The URL is a secret: never logged.
func (a *Agent) notify(ctx context.Context, title, text string) bool {
	body, _ := json.Marshal(map[string]any{
		"text": text,
		"bot":  map[string]string{"name": "UniDash"},
		"card": map[string]string{"title": title, "theme": "modern-inline"},
	})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, a.cfg.WatchWebhook, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		log.Printf("watcher: webhook post failed")
		return false
	}
	resp.Body.Close()
	return resp.StatusCode < 300
}
