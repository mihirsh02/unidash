package main

import (
	"path/filepath"
	"testing"
)

// A build with the dashboard's address built in installs with no flags: it
// announces there and reports activity, on an upgrade of an older install
// too. Flags win, and --no-activity sticks until --activity.
func TestBuiltinAPIURLIsTheDefault(t *testing.T) {
	defer func(v string) { builtinAPIURL = v }(builtinAPIURL)
	builtinAPIURL = "https://unidash.example"
	cfg := filepath.Join(t.TempDir(), "agent.json")

	if err := writeInstallConfig(nil, cfg); err != nil {
		t.Fatal(err)
	}
	c, _ := loadConfig(cfg)
	if c.APIURL != "https://unidash.example" || !c.Activity {
		t.Fatalf("plain install: api_url=%q activity=%v", c.APIURL, c.Activity)
	}

	if err := writeInstallConfig([]string{"--no-activity"}, cfg); err != nil {
		t.Fatal(err)
	}
	c, _ = loadConfig(cfg)
	if c.APIURL != "https://unidash.example" || c.Activity {
		t.Fatalf("--no-activity: api_url=%q activity=%v", c.APIURL, c.Activity)
	}
	if err := writeInstallConfig(nil, cfg); err != nil {
		t.Fatal(err)
	}
	if c, _ = loadConfig(cfg); c.Activity {
		t.Fatal("a plain upgrade after --no-activity turned activity back on")
	}
	if err := writeInstallConfig([]string{"--activity"}, cfg); err != nil {
		t.Fatal(err)
	}
	if c, _ = loadConfig(cfg); !c.Activity {
		t.Fatal("--activity did not turn it back on")
	}

	// An older install that had an address but never asked for activity gets it.
	old := filepath.Join(t.TempDir(), "agent.json")
	builtinAPIURL = ""
	if err := writeInstallConfig([]string{"--api-url", "https://unidash.example"}, old); err != nil {
		t.Fatal(err)
	}
	builtinAPIURL = "https://unidash.example"
	if err := writeInstallConfig(nil, old); err != nil {
		t.Fatal(err)
	}
	if c, _ = loadConfig(old); !c.Activity {
		t.Fatal("upgrade of an older install did not turn activity on")
	}

	other := filepath.Join(t.TempDir(), "agent.json")
	if err := writeInstallConfig([]string{"--api-url", "https://other.example"}, other); err != nil {
		t.Fatal(err)
	}
	c, _ = loadConfig(other)
	if c.APIURL != "https://other.example" || !c.Activity {
		t.Fatalf("--api-url given: api_url=%q activity=%v", c.APIURL, c.Activity)
	}
}
