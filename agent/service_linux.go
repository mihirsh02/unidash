package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
)

const binPath = "/usr/local/bin/unidash-agent"

func runService(cfgPath string) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return run(ctx, cfgPath)
}

func interactive(string) { usage() }

func hasDefaultRoute(name string, _ int) bool {
	b, _ := os.ReadFile(procfs + "/net/route")
	for _, line := range strings.Split(string(b), "\n")[1:] {
		fs := strings.Fields(line)
		if len(fs) > 2 && fs[0] == name && fs[1] == "00000000" {
			return true
		}
	}
	return false
}

const systemdUnit = `[Unit]
Description=UniDash agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/unidash-agent run
Restart=always
RestartSec=5
Nice=10
IOSchedulingClass=idle
MemoryMax=128M

[Install]
WantedBy=multi-user.target
`

const openrcScript = `#!/sbin/openrc-run
description="UniDash agent"
command=/usr/local/bin/unidash-agent
command_args=run
command_background=true
pidfile=/run/unidash-agent.pid
supervisor=supervise-daemon
respawn_delay=5
depend() { need net; }
`

const sysvScript = `#!/bin/sh
### BEGIN INIT INFO
# Provides:          unidash-agent
# Required-Start:    $network $remote_fs
# Required-Stop:     $network $remote_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: UniDash agent
### END INIT INFO
PID=/run/unidash-agent.pid
case "$1" in
  start) start-stop-daemon --start --background --make-pidfile --pidfile $PID --exec /usr/local/bin/unidash-agent -- run ;;
  stop) start-stop-daemon --stop --pidfile $PID; rm -f $PID ;;
  restart) $0 stop; $0 start ;;
  *) echo "usage: $0 {start|stop|restart}"; exit 1 ;;
esac
`

func initSystem() string {
	switch {
	case dirExists("/run/systemd/system"):
		return "systemd"
	case hasCmd("openrc-run"):
		return "openrc"
	default:
		return "sysv"
	}
}

func dirExists(p string) bool { st, err := os.Stat(p); return err == nil && st.IsDir() }

func sh(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	return cmd.Run()
}

func serviceCommand(cmd string, args []string, cfgPath string) error {
	if os.Geteuid() != 0 {
		return errors.New("run as root")
	}
	init := initSystem()
	switch cmd {
	case "install":
		if err := writeInstallConfig(args, cfgPath); err != nil {
			return err
		}
		if err := copySelf(binPath); err != nil {
			return err
		}
		if err := installActivityHook(cfgPath); err != nil {
			return err
		}
		switch init {
		case "systemd":
			if err := os.WriteFile("/etc/systemd/system/unidash-agent.service", []byte(systemdUnit), 0o644); err != nil {
				return err
			}
			sh("systemctl", "daemon-reload")
			return sh("systemctl", "enable", "--now", "unidash-agent")
		case "openrc":
			if err := os.WriteFile("/etc/init.d/unidash-agent", []byte(openrcScript), 0o755); err != nil {
				return err
			}
			sh("rc-update", "add", "unidash-agent", "default")
			return sh("rc-service", "unidash-agent", "restart")
		default:
			if err := os.WriteFile("/etc/init.d/unidash-agent", []byte(sysvScript), 0o755); err != nil {
				return err
			}
			if hasCmd("update-rc.d") {
				sh("update-rc.d", "unidash-agent", "defaults")
			} else if hasCmd("chkconfig") {
				sh("chkconfig", "--add", "unidash-agent")
			}
			return sh("/etc/init.d/unidash-agent", "restart")
		}
	case "uninstall":
		switch init {
		case "systemd":
			sh("systemctl", "disable", "--now", "unidash-agent")
			os.Remove("/etc/systemd/system/unidash-agent.service")
			sh("systemctl", "daemon-reload")
		case "openrc":
			sh("rc-service", "unidash-agent", "stop")
			sh("rc-update", "del", "unidash-agent", "default")
			os.Remove("/etc/init.d/unidash-agent")
		default:
			sh("/etc/init.d/unidash-agent", "stop")
			if hasCmd("update-rc.d") {
				sh("update-rc.d", "-f", "unidash-agent", "remove")
			}
			os.Remove("/etc/init.d/unidash-agent")
		}
		os.Remove(binPath)
		os.Remove(activityHookPath)
		fmt.Println("removed; config kept in /etc/unidash, state in /var/lib/unidash")
		return nil
	case "start", "stop":
		switch init {
		case "systemd":
			return sh("systemctl", cmd, "unidash-agent")
		case "openrc":
			return sh("rc-service", "unidash-agent", cmd)
		default:
			return sh("/etc/init.d/unidash-agent", cmd)
		}
	}
	return nil
}
