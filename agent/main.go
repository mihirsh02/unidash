// Command unidash-agent is UniDash's host agent: it serves the metrics UniDash
// reads, announces the host to the UniDash API, watches UniDash from outside
// and keeps itself up to date.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"sync"
	"time"
)

// Set at build time: -ldflags "-X main.version=2026.10.27"
var version = "dev"

// builtinAPIURL is the UniDash address built into this binary (build.sh,
// UNIDASH_API_URL - Jenkins sets it to the dashboard's own). An install given
// no --api-url announces here, so the installers the dashboard serves need
// no flags at all. Empty in a build made without one.
var builtinAPIURL = ""

// updateSearch is how Windows looks for updates: "auto" (Microsoft Update,
// falling back to WSUS/offline when unreachable), "online" or "offline".
var updateSearch = "auto"

var elevatedLog string

type Database struct {
	Name         string `json:"name"`
	Engine       string `json:"engine"` // postgres | mysql | mssql
	Host         string `json:"host"`
	Port         int    `json:"port"`
	User         string `json:"user"`
	PasswordFile string `json:"password_file"`
	DBName       string `json:"dbname"`
	SSLMode      string `json:"sslmode"`
}

type Config struct {
	APIURL       string     `json:"api_url"`
	EnrollCode   string     `json:"enroll_code,omitempty"`
	CACert       string     `json:"ca_cert,omitempty"`
	Port         int        `json:"port"`
	WatchWebhook string     `json:"watch_webhook,omitempty"`
	AutoUpdate   *bool      `json:"auto_update,omitempty"`
	UpdateURL    string     `json:"update_url,omitempty"`
	Channel      string     `json:"channel,omitempty"`
	MetricsToken string     `json:"metrics_token,omitempty"`
	UpdateSearch string     `json:"update_search,omitempty"` // Windows: auto | online | offline
	Activity     bool       `json:"activity,omitempty"`      // report sign-ins and commands (activity.go)
	NoActivity   bool       `json:"no_activity,omitempty"`   // --no-activity was given: a built-in default does not turn it back on
	Databases    []Database `json:"databases,omitempty"`

	path string
}

func (c *Config) autoUpdate() bool { return c.AutoUpdate == nil || *c.AutoUpdate }

func loadConfig(path string) (*Config, error) {
	c := &Config{Port: defaultPort, Channel: "stable", path: path}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return c, nil // metrics-only agent
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return c, nil
}

// save rewrites the config atomically, owner-only.
func (c *Config) save() error {
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(c.path, b, 0o600)
}

func writeFileAtomic(path string, b []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

type Agent struct {
	cfg   *Config
	cfgMu sync.Mutex
	slow  *slowCache
	ipmi  *slowCache // BMC sensors, only where Windows found a BMC

	lastActivityErr string
}

func (a *Agent) metricsHandler(w http.ResponseWriter, r *http.Request) {
	if t := a.cfg.MetricsToken; t != "" {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+t)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
	}
	m := NewMetrics()
	if r.URL.Query().Get("module") == "db" {
		collectDatabase(m, a.cfg, r.URL.Query().Get("name"))
	} else {
		collectHost(m)
		m.Gauge("unidash_agent_info", L("version", version), 1)
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	m.WriteTo(w)
	if r.URL.Query().Get("module") != "db" {
		w.Write(a.slow.get()) // names never overlap the host page's
		w.Write(a.ipmi.get())
	}
}

func run(ctx context.Context, cfgPath string) error {
	cfg, err := loadConfig(cfgPath)
	if err != nil {
		return err
	}
	// A soft ceiling: the GC works harder near it instead of growing the heap.
	debug.SetMemoryLimit(24 << 20)
	trialStart()
	a := &Agent{cfg: cfg, slow: newSlowCache(cfgPath, "slow", slowInterval)}
	go a.trialPassed(ctx, cfg.Port)
	go a.slow.loop(ctx)
	if ipmiPresent() {
		a.ipmi = newSlowCache(cfgPath, "ipmi", time.Minute)
		go a.ipmi.loop(ctx)
	}

	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", cfg.Port))
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /metrics", a.metricsHandler)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 30 * time.Second}
	go func() { <-ctx.Done(); srv.Close() }()
	log.Printf("unidash-agent %s listening on %s", version, ln.Addr())

	// The API probes our port before accepting an address, so announce only
	// once the listener is up.
	if cfg.APIURL != "" {
		go a.announceLoop(ctx)
		if cfg.WatchWebhook != "" {
			go a.watchLoop(ctx)
		}
		if cfg.Activity {
			go a.activityLoop(ctx)
		}
	}
	if a.updateBase() != "" {
		go a.updateLoop(ctx)
	}
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func main() {
	cfgPath := flag.String("config", defaultConfigPath, "config file")
	flag.StringVar(&elevatedLog, "elevated-log", "", "internal: where the UAC-elevated copy writes its output")
	flag.Parse()
	switch flag.Arg(0) {
	case "version":
		fmt.Println(version)
	case "metrics": // print one page, for debugging
		m := NewMetrics()
		collectHost(m)
		m.WriteTo(os.Stdout)
		s := newSlowCache(*cfgPath, "slow", 0)
		s.refresh()
		os.Stdout.Write(s.get())
		if ipmiPresent() {
			s = newSlowCache(*cfgPath, "ipmi", 0)
			s.refresh()
			os.Stdout.Write(s.get())
		}
	case "slow": // run by the agent itself, see slowCache
		if cfg, err := loadConfig(*cfgPath); err == nil && cfg.UpdateSearch != "" {
			updateSearch = cfg.UpdateSearch
		}
		m := NewMetrics()
		collectSlow(m)
		m.WriteTo(os.Stdout)
	case "activity": // print what the last 10 minutes (or N hours) would send, for checking the setup
		if h, _ := strconv.Atoi(flag.Arg(1)); h > 0 {
			activityFirstRead = time.Duration(h) * time.Hour
		}
		stateDir = os.TempDir() // a look, not the service's cursor or sessions
		events, _, err := newActivityReader().read(context.Background(), "", activityBatch)
		if err != nil {
			log.Fatal(err)
		}
		for i := range events {
			events[i].clip()
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		enc.Encode(map[string]any{"events": events})
	case "ipmi": // run by the agent itself every minute where there is a BMC
		m := NewMetrics()
		collectIPMI(m)
		m.WriteTo(os.Stdout)
	case "install", "uninstall", "start", "stop":
		if err := serviceCommand(flag.Arg(0), flag.Args()[1:], *cfgPath); err != nil {
			log.Fatal(err)
		}
	case "run": // what the service runs
		if err := runService(*cfgPath); err != nil {
			log.Fatal(err)
		}
	case "":
		interactive(*cfgPath) // double-clicked: a small setup prompt on Windows
	default:
		usage()
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `usage: unidash-agent [-config file] <command>

  install [flags]   install or update the service; flags: --api-url --code --ca-cert --port
                    --update-url --update-key --channel --no-auto-update --watch-webhook --metrics-token
                    --activity | --no-activity (sign-ins, commands and elevations for the Activity panel)
  uninstall         remove the service (config is kept)
  start | stop      start or stop the service
  metrics           print the page Prometheus would get
  activity [hours]  print the sign-ins and commands of the last 10 minutes (or hours) as the API would get them
  version           print the version
  run               run in the foreground (what the service runs)
`)
	os.Exit(2)
}
