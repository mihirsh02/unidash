package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	serviceName  = "unidash-agent"
	binPath      = `C:\Program Files\UniDash\unidash-agent.exe`
	logPath      = `C:\ProgramData\UniDash\agent.log`
	firewallRule = "UniDash agent"
)

var procGetConsoleProcessList = kernel32.NewProc("GetConsoleProcessList")

// interactive is what a double-click does: show the agent's state, then offer
// to install or update it. Started from a terminal, it prints usage instead.
func interactive(cfgPath string) {
	var pids [4]uint32
	n, _, _ := procGetConsoleProcessList.Call(uintptr(unsafe.Pointer(&pids[0])), 4)
	if n > 1 { // a terminal shares our console: not a double-click
		usage()
	}
	in := bufio.NewReader(os.Stdin)
	ask := func(q string) string {
		fmt.Print(q)
		s, _ := in.ReadString('\n')
		return strings.TrimSpace(s)
	}
	defer ask("\nPress Enter to close.")

	fmt.Printf("UniDash agent %s\n\n", version)
	fmt.Printf("  Service:  %s\n", serviceState())
	hc := &http.Client{Timeout: 3 * time.Second}
	if resp, err := hc.Get(fmt.Sprintf("http://127.0.0.1:%d/metrics", defaultPort)); err == nil {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		v := regexp.MustCompile(`unidash_agent_info\{version="([^"]+)"`).FindSubmatch(b)
		if v != nil {
			fmt.Printf("  Running:  version %s, serving metrics on port %d\n", v[1], defaultPort)
		}
	}
	fmt.Println("\nInstall or update this machine's agent. Leave a field blank to keep what is set.")
	var args []string
	if s := ask("  UniDash address (e.g. https://192.168.0.57): "); s != "" {
		args = append(args, "--api-url", s)
	}
	if s := ask("  Enrolment code (UniDash > Admin > Enrolment codes): "); s != "" {
		args = append(args, "--code", s)
	}
	if s := ask("  CA certificate file, if UniDash uses an internal CA: "); s != "" {
		args = append(args, "--ca-cert", strings.Trim(s, `"`))
	}
	if strings.ToLower(ask("\nInstall now? Windows will ask for administrator rights. [Y/n] ")) == "n" {
		return
	}
	fmt.Println()
	if err := serviceCommand("install", args, cfgPath); err != nil {
		fmt.Println("Failed:", err)
	}
}

func serviceState() string {
	scm, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return "unknown"
	}
	defer windows.CloseServiceHandle(scm)
	name, _ := windows.UTF16PtrFromString(serviceName)
	h, err := windows.OpenService(scm, name, windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return "not installed"
	}
	defer windows.CloseServiceHandle(h)
	var st windows.SERVICE_STATUS
	if windows.QueryServiceStatus(h, &st) != nil {
		return "installed"
	}
	if st.CurrentState == windows.SERVICE_RUNNING {
		return "installed, running"
	}
	return "installed, stopped"
}

const legacyDir = `C:\Program Files\windows_exporter`

// importLegacy takes over from windows_exporter and unidash-agent.ps1: it
// stops and disables them (left installed, so they can be switched back on)
// and carries over the old agent's settings and key, so UniDash keeps
// recognising this machine.
func importLegacy(cfgPath string) {
	if m, err := mgr.Connect(); err == nil {
		if s, err := m.OpenService("windows_exporter"); err == nil {
			if st, err := s.Query(); err == nil && st.State != svc.Stopped {
				s.Control(svc.Stop)
				fmt.Println("stopped windows_exporter")
			}
			if c, err := s.Config(); err == nil && c.StartType != mgr.StartDisabled {
				c.StartType = mgr.StartDisabled
				s.UpdateConfig(c)
				fmt.Println("disabled windows_exporter (still installed)")
			}
			s.Close()
		}
		m.Disconnect()
	}
	if exec.Command("schtasks", "/Change", "/TN", "UniDash agent", "/DISABLE").Run() == nil {
		fmt.Println(`disabled scheduled task "UniDash agent"`)
	}

	b, err := os.ReadFile(filepath.Join(legacyDir, "unidash-agent.json"))
	if err != nil {
		return
	}
	var old struct {
		APIURL       string `json:"apiUrl"`
		Code         string `json:"code"`
		WatchWebhook string `json:"watchWebhook"`
		AutoUpdate   *bool  `json:"autoUpdate"`
	}
	if json.Unmarshal(b, &old) != nil {
		return
	}
	c, err := loadConfig(cfgPath)
	if err != nil || c.APIURL != "" {
		return // already configured: an install flag or an earlier run wins
	}
	c.APIURL, c.EnrollCode, c.WatchWebhook, c.AutoUpdate = old.APIURL, old.Code, old.WatchWebhook, old.AutoUpdate
	if err := c.save(); err == nil {
		fmt.Printf("imported settings from the old agent (%s)\n", old.APIURL)
	}
	if key, err := os.ReadFile(filepath.Join(legacyDir, "unidash-agent.key")); err == nil && readFile(statePath("agent.key")) == "" {
		if writeFileAtomic(statePath("agent.key"), key, 0o600) == nil {
			fmt.Println("imported the old agent's key")
		}
	}
}

type service struct{ cfgPath string }

func (s service) Execute(_ []string, req <-chan svc.ChangeRequest, st chan<- svc.Status) (bool, uint32) {
	st <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- run(ctx, s.cfgPath) }()
	st <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case err := <-done:
			cancel()
			if err != nil {
				log.Print(err)
				return false, 1 // non-zero: the service manager restarts us
			}
			return false, 0
		case r := <-req:
			switch r.Cmd {
			case svc.Interrogate:
				st <- r.CurrentStatus
			case svc.Stop, svc.Shutdown:
				st <- svc.Status{State: svc.StopPending}
				cancel()
				<-done
				return false, 0
			}
		}
	}
}

func runService(cfgPath string) error {
	if is, _ := svc.IsWindowsService(); !is {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		return run(ctx, cfgPath)
	}
	// A service has no console: log to a file, restarted when it grows big.
	if st, err := os.Stat(logPath); err == nil && st.Size() > 5<<20 {
		os.Rename(logPath, logPath+".1")
	}
	if f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		log.SetOutput(f)
	}
	return svc.Run(serviceName, service{cfgPath})
}

// lockDown leaves a file or folder readable by SYSTEM and Administrators only:
// it holds the enrolment code, agent key and database passwords.
func lockDown(path string) error {
	sd, err := windows.SecurityDescriptorFromString("D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}

var (
	shell32             = windows.NewLazySystemDLL("shell32.dll")
	procShellExecuteExW = shell32.NewProc("ShellExecuteExW")
)

type shellExecuteInfo struct {
	Size            uint32
	Mask            uint32
	Hwnd            uintptr
	Verb, File      *uint16
	Params, Dir     *uint16
	Show            int32
	InstApp, IDList uintptr
	Class           *uint16
	KeyClass        uintptr
	HotKey          uint32
	IconOrMonitor   uintptr
	Process         windows.Handle
}

// elevate re-runs this command as Administrator through the UAC prompt and
// shows what the elevated copy printed.
func elevate(cmd string, args []string, cfgPath string) error {
	exe, _ := os.Executable()
	out := filepath.Join(os.TempDir(), "unidash-agent-elevated.log")
	os.Remove(out)
	params := windows.ComposeCommandLine(append([]string{"-config", cfgPath, "-elevated-log", out, cmd}, args...))
	verb, _ := windows.UTF16PtrFromString("runas")
	file, _ := windows.UTF16PtrFromString(exe)
	p, _ := windows.UTF16PtrFromString(params)
	info := shellExecuteInfo{Mask: 0x40 /* SEE_MASK_NOCLOSEPROCESS */, Verb: verb, File: file, Params: p, Show: windows.SW_HIDE}
	info.Size = uint32(unsafe.Sizeof(info))
	if r, _, err := procShellExecuteExW.Call(uintptr(unsafe.Pointer(&info))); r == 0 {
		return fmt.Errorf("administrator rights are needed: %v", err)
	}
	defer windows.CloseHandle(info.Process)
	windows.WaitForSingleObject(info.Process, windows.INFINITE)
	var code uint32
	windows.GetExitCodeProcess(info.Process, &code)
	if b, err := os.ReadFile(out); err == nil {
		os.Stdout.Write(b)
		os.Remove(out)
	}
	if code != 0 {
		return fmt.Errorf("exit status %d", code)
	}
	return nil
}

func serviceCommand(cmd string, args []string, cfgPath string) error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return elevate(cmd, args, cfgPath)
	}
	if elevatedLog != "" {
		// We are the UAC copy: our console is hidden, so print into the file
		// the copy that asked for us will show.
		if f, err := os.Create(elevatedLog); err == nil {
			os.Stdout, os.Stderr = f, f
			log.SetOutput(f)
		}
	}
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connecting to the service manager (run as Administrator): %w", err)
	}
	defer m.Disconnect()

	switch cmd {
	case "install":
		dataDir := filepath.Dir(cfgPath)
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return err
		}
		if err := lockDown(dataDir); err != nil {
			return fmt.Errorf("securing %s: %w", dataDir, err)
		}
		// --here: the setup wizard has already put this exe where the user
		// chose; run the service from there instead of copying it.
		target := binPath
		if i := slices.Index(args, "--here"); i >= 0 {
			args = slices.Delete(args, i, i+1)
			target, _ = os.Executable()
		}
		importLegacy(cfgPath)
		if err := writeInstallConfig(args, cfgPath); err != nil {
			return err
		}
		installActivityPolicy(cfgPath)
		if s, err := m.OpenService(serviceName); err == nil {
			s.Control(svc.Stop)
			s.Close()
			time.Sleep(2 * time.Second)
		}
		if err := copySelf(target); err != nil {
			return err
		}
		cmdLine := `"` + target + `" run`
		s, err := m.OpenService(serviceName)
		if err != nil {
			s, err = m.CreateService(serviceName, target, mgr.Config{
				DisplayName: "UniDash agent",
				Description: "Serves this machine's metrics to UniDash and keeps itself up to date.",
				StartType:   mgr.StartAutomatic,
			}, "run")
			if err != nil {
				return err
			}
		} else if c, err := s.Config(); err == nil && c.BinaryPathName != cmdLine {
			c.BinaryPathName = cmdLine // moved to a new folder
			c.StartType = mgr.StartAutomatic
			if err := s.UpdateConfig(c); err != nil {
				return err
			}
		}
		binPath := target
		defer s.Close()
		s.SetRecoveryActions([]mgr.RecoveryAction{
			{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
			{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
			{Type: mgr.ServiceRestart, Delay: 30 * time.Second},
		}, 86400)
		s.SetRecoveryActionsOnNonCrashFailures(true)

		c, _ := loadConfig(cfgPath)
		exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name="+firewallRule).Run()
		if err := exec.Command("netsh", "advfirewall", "firewall", "add", "rule", "name="+firewallRule,
			"dir=in", "action=allow", "protocol=TCP", "localport="+strconv.Itoa(c.Port), "program="+binPath).Run(); err != nil {
			log.Printf("firewall rule not added: %v", err)
		}
		os.Remove(statePath("announce.status"))
		if err := s.Start(); err != nil {
			return err
		}
		// Done only when it answers.
		url := fmt.Sprintf("http://127.0.0.1:%d/metrics", c.Port)
		serving := false
		for range 20 {
			time.Sleep(500 * time.Millisecond)
			if resp, err := http.Get(url); err == nil {
				resp.Body.Close()
				serving = true
				break
			}
		}
		if !serving {
			return fmt.Errorf("service started but %s does not answer; see %s", url, logPath)
		}
		fmt.Printf("UniDash agent %s is installed and running.\n\nMetrics: %s\n", version, url)
		if c.APIURL == "" {
			fmt.Println("UniDash: no address given, so this machine is not reporting to UniDash.")
			return nil
		}
		// Wait for the service's first announce and report how it went.
		for range 30 {
			time.Sleep(time.Second)
			if st := readFile(statePath("announce.status")); st != "" {
				if st == "ok" {
					fmt.Printf("UniDash: announced to %s - this machine is enrolled.\n", c.APIURL)
				} else {
					fmt.Printf("UniDash: announcing to %s failed:\n  %s\n\nThe agent keeps retrying. If it needs an enrolment code, run setup again and enter one.\n",
						c.APIURL, strings.TrimPrefix(st, "error: "))
				}
				return nil
			}
		}
		fmt.Printf("UniDash: no answer yet from %s; the agent keeps trying (log: %s).\n", c.APIURL, logPath)
		return nil

	case "uninstall":
		s, err := m.OpenService(serviceName)
		if err != nil {
			return err
		}
		installed := binPath
		if c, err := s.Config(); err == nil {
			installed = strings.Trim(strings.TrimSuffix(c.BinaryPathName, " run"), `"`)
		}
		s.Control(svc.Stop)
		time.Sleep(2 * time.Second)
		err = s.Delete()
		s.Close()
		exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name="+firewallRule).Run()
		// The setup wizard's uninstaller removes its own files (--keep-files).
		if !slices.Contains(args, "--keep-files") {
			os.Remove(installed)
		}
		fmt.Println(`removed; config kept in C:\ProgramData\UniDash`)
		return err

	case "start", "stop":
		s, err := m.OpenService(serviceName)
		if err != nil {
			return err
		}
		defer s.Close()
		if cmd == "start" {
			return s.Start()
		}
		_, err = s.Control(svc.Stop)
		return err
	}
	return errors.New("unknown command")
}
