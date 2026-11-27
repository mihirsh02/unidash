package main

import (
	"os/exec"
	"strings"
	"syscall"
)

const agentBinary = "/usr/local/bin/unidash-agent"

// installFormat is the package format that owns the agent binary here, so an
// update arrives the way the machine was set up; "tar" for the tar.gz.
func installFormat() string {
	switch {
	case exec.Command("dpkg", "-S", agentBinary).Run() == nil:
		return "deb"
	case exec.Command("rpm", "-qf", agentBinary).Run() == nil:
		return "rpm"
	case exec.Command("apk", "info", "--who-owns", agentBinary).Run() == nil:
		return "apk"
	}
	return "tar"
}

// runInstaller installs the package outside this service, so the restart the
// package triggers does not kill the install half way: a transient systemd
// unit where there is systemd, a new session elsewhere. The package keeps
// /etc/unidash as it is.
func runInstaller(path string) error {
	q := "'" + strings.ReplaceAll(path, "'", `'\''`) + "'"
	var script string
	switch {
	case strings.HasSuffix(path, ".deb"):
		script = "dpkg -i " + q
	case strings.HasSuffix(path, ".rpm"):
		script = "rpm -U --replacepkgs --oldpackage " + q
	case strings.HasSuffix(path, ".apk"):
		script = "apk add --allow-untrusted " + q // the manifest signature is the check
	default:
		script = `d=$(mktemp -d) && tar -xzf ` + q + ` -C "$d" && "$d"/*/install.sh; rm -rf "$d"`
	}
	script += " >" + statePath("update-install.log") + " 2>&1"
	var cmd *exec.Cmd
	if _, err := exec.LookPath("systemd-run"); err == nil {
		cmd = exec.Command("systemd-run", "--collect", "--quiet", "--unit", "unidash-agent-update", "sh", "-c", script)
		return cmd.Run()
	}
	cmd = exec.Command("sh", "-c", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
