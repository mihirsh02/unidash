package main

import (
	_ "embed"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
)

// builtinCA is UniDash's internal CA certificate (public), trusted beside the
// system's roots unless --ca-cert names another.
//
//go:embed unidash-ca.pem
var builtinCA []byte

// writeInstallConfig merges install flags into the config file (keeping what
// an earlier install wrote) and copies the CA and updater key beside it.
func writeInstallConfig(args []string, cfgPath string) error {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	apiURL := fs.String("api-url", "", "UniDash address, e.g. https://unidash.internal")
	code := fs.String("code", "", "one-time enrolment code from UniDash")
	caCert := fs.String("ca-cert", "", "CA certificate file to trust for UniDash and the updater")
	port := fs.Int("port", 0, "metrics port")
	webhook := fs.String("watch-webhook", "", "Cliq webhook for the outside watcher")
	updateURL := fs.String("update-url", "", "agent-updater address, e.g. http://unidash.internal:444")
	updateKey := fs.String("update-key", "", "updater public key (PEM)")
	channel := fs.String("channel", "", "update channel: stable or canary")
	noAuto := fs.Bool("no-auto-update", false, "never self-update")
	token := fs.String("metrics-token", "", "require this bearer token on /metrics")
	activity := fs.Bool("activity", false, "report sign-ins, commands and elevations to UniDash")
	noActivity := fs.Bool("no-activity", false, "stop reporting them")
	if err := fs.Parse(args); err != nil {
		return err
	}
	c, err := loadConfig(cfgPath)
	if err != nil {
		return err
	}
	dir := filepath.Dir(cfgPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if runtime.GOOS != "windows" { // Windows gets an ACL in serviceCommand
		os.Chmod(dir, 0o700) // an older agent may have left it world-readable
	}
	set := func(dst *string, v string) {
		if v != "" {
			*dst = v
		}
	}
	// A build with the dashboard's address built in (main.builtinAPIURL) is
	// that dashboard's own: an install with no --api-url announces there, and
	// activity is on unless this host was told --no-activity, now or before.
	// So the packages the dashboard serves install, and upgrade, with no flags.
	if builtinAPIURL != "" {
		if c.APIURL == "" {
			c.APIURL = builtinAPIURL
		}
		if !*noActivity && !c.NoActivity {
			c.Activity = true
		}
	}
	set(&c.APIURL, *apiURL)
	set(&c.EnrollCode, *code)
	set(&c.WatchWebhook, *webhook)
	set(&c.UpdateURL, *updateURL)
	set(&c.Channel, *channel)
	set(&c.MetricsToken, *token)
	if *port != 0 {
		c.Port = *port
	}
	if *noAuto {
		f := false
		c.AutoUpdate = &f
	}
	if *activity {
		c.Activity = true
		c.NoActivity = false
	}
	if *noActivity {
		c.Activity = false
		c.NoActivity = true
	}
	if *caCert == "" && c.CACert == "" {
		// No CA given and none from an earlier install: UniDash's own,
		// built into this binary (unidash-ca.pem) - so a plain install, or
		// a silent update, trusts UniDash's certificate with nothing to pick.
		dst := filepath.Join(dir, "ca.pem")
		if err := os.WriteFile(dst, builtinCA, 0o644); err != nil {
			return err
		}
		c.CACert = dst
	}
	if *caCert != "" {
		dst := filepath.Join(dir, "ca.pem")
		if err := copyFile(*caCert, dst, 0o644); err != nil {
			return err
		}
		c.CACert = dst
	}
	if *updateKey != "" {
		if _, err := loadUpdateKey(*updateKey); err != nil {
			return fmt.Errorf("--update-key: %w", err)
		}
		if err := copyFile(*updateKey, updateKeyPath(), 0o644); err != nil {
			return err
		}
	}
	return c.save()
}

func copyFile(src, dst string, mode os.FileMode) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return writeFileAtomic(dst, b, mode)
}

// copySelf installs the running binary at dst unless it already runs from there.
func copySelf(dst string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if exe, _ = filepath.EvalSymlinks(exe); exe == dst {
		return nil
	}
	in, err := os.Open(exe)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	out.Close()
	return os.Rename(tmp, dst)
}
