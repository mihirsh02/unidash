package main

import (
	"bufio"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Self-update from a signed manifest that UniDash serves (or an agent-updater
// at --update-url):
//
//	serial <unix time>
//	channel <canary|stable>
//	file <component> <version> <platform>-<format> <installer file> <sha256>
//
// signed (manifest.txt.sig) with RSA PKCS#1 v1.5 over SHA-256 by a key that
// never sits on UniDash; its public half is built into the agent
// (update-key.pem). The update IS the installer - the same Inno setup, deb,
// rpm, apk or tar.gz a first install uses - run silently by the service, which
// already has the rights the first, admin, install gave it. The API's "update
// now" offer only triggers an early check; the manifest stays the truth.

const component = "unidash_agent"

type manifestFile struct{ version, name, sha string }

type updateState struct {
	Serial   int64    `json:"serial"`
	Pending  string   `json:"pending,omitempty"`  // version just installed, on trial
	Attempts int      `json:"attempts,omitempty"` // starts of the pending version
	Held     []string `json:"held,omitempty"`     // versions that failed their trial
}

// updateReport is what the agent tells UniDash about its update, in every
// announcement (announce.go): the Agents tab shows it live. Written at each
// step and kept across the restart the installer causes.
type updateReport struct {
	Version string    `json:"version"`
	Status  string    `json:"status"` // downloading | installing | verifying | ok | failed
	Detail  string    `json:"detail,omitempty"`
	At      time.Time `json:"at"`
}

func reportUpdate(status, version, detail string) {
	b, _ := json.Marshal(updateReport{Version: version, Status: status, Detail: detail, At: time.Now().UTC()})
	if err := writeFileAtomic(statePath("update.report"), b, 0o600); err != nil {
		log.Printf("update: saving report: %v", err)
	}
}

// pushStatus announces now, out of the loop's turn, so an update step reaches
// UniDash before the next one: the download and the install take seconds and
// the installer replaces this process, so a step left for the loop's next
// tick was never seen. Best effort; the loop sends it again regardless.
func (a *Agent) pushStatus(ctx context.Context) {
	if a.cfg.APIURL == "" {
		return
	}
	p := a.buildAnnouncement()
	if p == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := a.announce(ctx, p); err != nil {
		log.Printf("update: reporting the step: %v", err)
	}
}

func loadUpdateReport() *updateReport {
	b, err := os.ReadFile(statePath("update.report"))
	if err != nil {
		return nil
	}
	var r updateReport
	if json.Unmarshal(b, &r) != nil || r.Version == "" {
		return nil
	}
	return &r
}

func loadUpdateState() updateState {
	var s updateState
	b, _ := os.ReadFile(statePath("update.state"))
	_ = json.Unmarshal(b, &s)
	return s
}

func (s updateState) save() {
	b, _ := json.Marshal(s)
	if err := writeFileAtomic(statePath("update.state"), b, 0o600); err != nil {
		log.Printf("update: saving state: %v", err)
	}
}

//go:embed update-key.pem
var builtinUpdateKey []byte

// updateBase is where manifest.txt and the installers are: --update-url, or
// UniDash itself.
func (a *Agent) updateBase() string {
	if a.cfg.UpdateURL != "" {
		return strings.TrimRight(a.cfg.UpdateURL, "/")
	}
	if a.cfg.APIURL != "" {
		return strings.TrimRight(a.cfg.APIURL, "/") + "/api/agent/updates"
	}
	return ""
}

// updatePlatform is the manifest's platform field: OS, arch and the kind of
// installer this machine was set up with, e.g. linux-amd64-deb.
func updatePlatform() string { return platformName() + "-" + installFormat() }

func platformName() string {
	arch := runtime.GOARCH
	if arch == "arm" {
		arch = "armv7"
	}
	return runtime.GOOS + "-" + arch
}

// An offer from UniDash: the version, and how long to spread the start over.
type updateOffer struct {
	version string
	spread  time.Duration
}

var updateNow = make(chan updateOffer, 1)

func (a *Agent) requestUpdate(v string, spread time.Duration) {
	select {
	case updateNow <- updateOffer{v, spread}:
	default:
	}
}

// offerSpread is how long to wait at most before starting: what UniDash said,
// within half a minute and ten minutes, or ten when it said nothing.
func offerSpread(d time.Duration) time.Duration {
	switch {
	case d <= 0 || d > 10*time.Minute:
		return 10 * time.Minute
	case d < 30*time.Second:
		return 30 * time.Second
	}
	return d
}

func (a *Agent) updateLoop(ctx context.Context) {
	for {
		target := ""
		select {
		case <-ctx.Done():
			return
		case offer := <-updateNow:
			// UniDash tells every machine it asked at once; spread the starts
			// over what it said (more machines, longer) so a hundred do not
			// download together.
			target = offer.version
			select {
			case <-ctx.Done():
				return
			case <-time.After(rand.N(offerSpread(offer.spread))):
			}
		case <-time.After(24*time.Hour + rand.N(2*time.Hour)):
		}
		if !a.cfg.autoUpdate() {
			log.Printf("update: auto_update is off, not updating")
			continue
		}
		if err := a.checkUpdate(ctx, target); err != nil {
			log.Printf("update: %v", err)
		}
	}
}

// fetchTo streams an installer to `path`, returning its SHA-256: no 30 s cap
// (the announce client's) - a slow link gets half an hour - and no copy of
// it in memory, which the agent's soft limit is far below.
func (a *Agent) fetchTo(ctx context.Context, url, path string, limit int64) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	c := a.client()
	c.Timeout = 0
	resp, err := c.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("GET %s: HTTP %d", url, resp.StatusCode)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, limit))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(path)
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (a *Agent) fetch(ctx context.Context, url string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := a.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: HTTP %d", url, resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, limit))
}

// loadUpdateKey reads a PEM public key; with no file there, the built-in one.
func loadUpdateKey(path string) (*rsa.PublicKey, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) && path == updateKeyPath() {
		b, err = builtinUpdateKey, nil
	}
	if err != nil {
		return nil, err
	}
	blk, _ := pem.Decode(b)
	if blk == nil {
		return nil, errors.New("updater key: not PEM")
	}
	k, err := x509.ParsePKIXPublicKey(blk.Bytes)
	if err != nil {
		return nil, err
	}
	rk, ok := k.(*rsa.PublicKey)
	if !ok {
		return nil, errors.New("updater key: not RSA")
	}
	return rk, nil
}

// parseManifest verifies the signature and returns the manifest's serial and
// this agent's entry for our platform.
func parseManifest(body, sig []byte, key *rsa.PublicKey, channel string) (int64, *manifestFile, error) {
	h := sha256.Sum256(body)
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, h[:], sig); err != nil {
		return 0, nil, errors.New("bad signature")
	}
	var serial int64
	var gotChannel string
	var entry *manifestFile
	sc := bufio.NewScanner(strings.NewReader(string(body)))
	for sc.Scan() {
		fs := strings.Fields(sc.Text())
		switch {
		case len(fs) == 2 && fs[0] == "serial":
			serial, _ = strconv.ParseInt(fs[1], 10, 64)
		case len(fs) == 2 && fs[0] == "channel":
			gotChannel = fs[1]
		case len(fs) == 6 && fs[0] == "file" && fs[1] == component && fs[3] == updatePlatform():
			entry = &manifestFile{version: fs[2], name: fs[4], sha: fs[5]}
		}
	}
	switch {
	case gotChannel != channel:
		return 0, nil, fmt.Errorf("manifest is for channel %q, want %q", gotChannel, channel)
	case serial == 0:
		return 0, nil, errors.New("manifest has no serial")
	case entry != nil && (!versionRe.MatchString(entry.version) || !sha256Re.MatchString(entry.sha) ||
		entry.name != filepath.Base(entry.name)):
		return 0, nil, errors.New("malformed entry")
	}
	return serial, entry, nil
}

func (a *Agent) checkUpdate(ctx context.Context, target string) error {
	key, err := loadUpdateKey(updateKeyPath())
	if err != nil {
		return err
	}
	base := a.updateBase()
	body, err := a.fetch(ctx, base+"/"+a.cfg.Channel+"/manifest.txt", 1<<20)
	if err != nil {
		return err
	}
	sig, err := a.fetch(ctx, base+"/"+a.cfg.Channel+"/manifest.txt.sig", 4096)
	if err != nil {
		return err
	}
	serial, e, err := parseManifest(body, sig, key, a.cfg.Channel)
	if err != nil {
		return err
	}
	st := loadUpdateState()
	if serial < st.Serial {
		return fmt.Errorf("manifest serial %d older than %d seen: refusing replay", serial, st.Serial)
	}
	st.Serial = serial
	st.save()
	switch {
	case e == nil:
		return fmt.Errorf("no %s for %s in manifest", component, updatePlatform())
	case e.version == version:
		return nil
	case target != "" && e.version != target:
		return fmt.Errorf("UniDash offered %s but the %s manifest has %s", target, a.cfg.Channel, e.version)
	// An admin asking again (target set) is a deliberate retry: a hold is
	// often a reboot or a locked file, not a bad release.
	case target == "" && slices.Contains(st.Held, e.version):
		return fmt.Errorf("%s failed before; held until a newer one is published or an admin asks again", e.version)
	}

	reportUpdate("downloading", e.version, "")
	a.pushStatus(ctx)
	got, err := a.fetchTo(ctx, base+"/files/"+e.name, statePath("download.partial"), 200<<20)
	if err != nil {
		reportUpdate("failed", e.version, "download: "+err.Error())
		a.pushStatus(ctx)
		return err
	}
	if got != e.sha {
		os.Remove(statePath("download.partial"))
		reportUpdate("failed", e.version, "downloaded installer does not match the manifest hash")
		a.pushStatus(ctx)
		return errors.New("downloaded installer does not match the manifest hash")
	}
	// Kept: the one installed now becomes the rollback for the next one.
	cur, prev := installerPath(e.name, false), installerPath(e.name, true)
	if old := savedInstaller(false); old != "" {
		os.Remove(savedInstaller(true))
		os.Rename(old, prev)
	}
	if err := os.Rename(statePath("download.partial"), cur); err != nil {
		return err
	}
	st.Pending, st.Attempts = e.version, 0
	st.save()
	reportUpdate("installing", e.version, "")
	a.pushStatus(ctx)
	log.Printf("update: running the %s installer", e.version)
	// The installer stops and restarts this service; it runs detached so it
	// outlives us.
	if err := runInstaller(cur); err != nil {
		st.Pending = ""
		st.save()
		return fmt.Errorf("starting installer: %w", err)
	}
	return nil
}

// Installers are kept in the state dir as installer.<ext> (the current one)
// and installer-prev.<ext> (the one before, for rollback).
func installerPath(name string, prev bool) string {
	base := "installer"
	if prev {
		base = "installer-prev"
	}
	ext := filepath.Ext(name)
	if strings.HasSuffix(name, ".tar.gz") {
		ext = ".tar.gz"
	}
	return statePath(base + ext)
}

func savedInstaller(prev bool) string {
	base := "installer."
	if prev {
		base = "installer-prev."
	}
	m, _ := filepath.Glob(statePath(base + "*"))
	if len(m) == 0 {
		return ""
	}
	return m[0]
}

// trialStart runs at every start. A new version gets three starts to serve
// /metrics for a while; one that keeps dying is swapped back for the old one.
func trialStart() {
	st := loadUpdateState()
	if st.Pending == "" {
		return
	}
	if st.Pending != version {
		// The old binary is running again: the new one was rolled back.
		st.Held = append(st.Held, st.Pending)
		st.Pending, st.Attempts = "", 0
		st.save()
		return
	}
	st.Attempts++
	if st.Attempts > 3 {
		// Failed for good on this machine: held - so neither this start nor
		// the next tries it again - and the previous version reinstalled
		// when there is one (a machine's first update has none to go back to).
		st.Held = append(st.Held, version)
		st.Pending, st.Attempts = "", 0
		st.save()
		if prev := savedInstaller(true); prev != "" && runInstaller(prev) == nil {
			log.Printf("update: %s failed to stay up, reinstalling the previous version", version)
			reportUpdate("failed", version, "did not stay up; the previous version is back")
		} else {
			log.Printf("update: %s failed to stay up and there is no previous installer to go back to", version)
			reportUpdate("failed", version, "did not stay up, and there is no previous installer to go back to")
		}
		return
	}
	st.save()
}

// trialPassed confirms the new version once it has served metrics for a while.
func (a *Agent) trialPassed(ctx context.Context, port int) {
	st := loadUpdateState()
	if st.Pending != version {
		return
	}
	// Not pushed: the listener is not up yet, and UniDash probes the port of
	// whatever announces. The loop's first announcement, once it is, carries it.
	reportUpdate("verifying", version, "")
	select {
	case <-ctx.Done():
		return
	case <-time.After(30 * time.Second):
	}
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/metrics", port))
	if err != nil {
		return
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusUnauthorized {
		return
	}
	st.Pending, st.Attempts = "", 0
	st.save()
	reportUpdate("ok", version, "")
	a.pushStatus(ctx)
	log.Printf("update: %s confirmed", version)
}

func updateKeyPath() string { return filepath.Join(filepath.Dir(defaultConfigPath), "updater-key.pem") }
