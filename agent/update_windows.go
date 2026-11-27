package main

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// Windows is only ever installed by the Inno setup wizard.
func installFormat() string { return "setup" }

// runInstaller starts the setup wizard silently, detached from the service:
// the wizard stops the service before copying and starts it again after, and
// keeps the saved address, key and CA (it reads agent.json).
func runInstaller(path string) error {
	cmd := exec.Command(path, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-",
		"/LOG="+statePath("update-setup.log"))
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP,
		HideWindow:    true,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
