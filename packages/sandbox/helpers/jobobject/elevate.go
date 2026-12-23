// Self-elevation for provisioning. cp ships no installer and no service, so
// the one-time admin act happens interactively: `setup-elevated` relaunches
// this binary through ShellExecuteExW with the runas verb — the UAC prompt is
// the user's consent moment — then waits for the elevated copy to finish and
// propagates its exit code. The elevated copy does the work; this process
// never holds admin rights itself.

package main

import (
	"fmt"
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type shellExecuteInfoW struct {
	cbSize       uint32
	fMask        uint32
	hwnd         uintptr
	lpVerb       *uint16
	lpFile       *uint16
	lpParameters *uint16
	lpDirectory  *uint16
	nShow        int32
	hInstApp     uintptr
	lpIDList     uintptr
	lpClass      *uint16
	hkeyClass    uintptr
	dwHotKey     uint32
	hIcon        uintptr
	hProcess     uintptr
}

const (
	seeMaskNocloseprocess = 0x00000040
	seeMaskNoConsole      = 0x00008000
	swShowNormal          = 1
	errorCancelled        = 1223
)

var procShellExecuteExW = shell32.NewProc("ShellExecuteExW")

var shell32 = windows.NewLazySystemDLL("shell32.dll")

// runSetupElevated relaunches this binary as `setup` elevated and waits.
func runSetupElevated() int {
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "setup-elevated: resolve self: %v\n", err)
		return 1
	}
	verb, _ := windows.UTF16PtrFromString("runas")
	file, _ := windows.UTF16PtrFromString(self)
	params, _ := windows.UTF16PtrFromString("setup")
	info := shellExecuteInfoW{
		cbSize:       uint32(unsafe.Sizeof(shellExecuteInfoW{})),
		fMask:        seeMaskNocloseprocess,
		lpVerb:       verb,
		lpFile:       file,
		lpParameters: params,
		nShow:        swShowNormal,
	}
	r1, _, callErr := procShellExecuteExW.Call(uintptr(unsafe.Pointer(&info)))
	if r1 == 0 {
		if errno, ok := callErr.(syscall.Errno); ok && errno == errorCancelled {
			fmt.Fprintln(os.Stderr, "setup-elevated: elevation declined — sandbox network confinement stays unprovisioned")
			return 1
		}
		fmt.Fprintf(os.Stderr, "setup-elevated: ShellExecuteExW: %v\n", callErr)
		return 1
	}
	if info.hProcess == 0 {
		fmt.Fprintln(os.Stderr, "setup-elevated: no process handle returned")
		return 1
	}
	defer windows.CloseHandle(windows.Handle(info.hProcess))
	fmt.Println("setup-elevated: elevated provisioning running (consent recorded by UAC)...")
	procWaitForSingleObjectEx.Call(info.hProcess, ^uintptr(0), 0)
	var code uint32
	r1, _, err = procGetExitCodeProcess.Call(info.hProcess, uintptr(unsafe.Pointer(&code)))
	if r1 == 0 {
		fmt.Fprintf(os.Stderr, "setup-elevated: GetExitCodeProcess: %v\n", err)
		return 1
	}
	if code != 0 {
		fmt.Fprintf(os.Stderr, "setup-elevated: elevated setup failed (rc=%d)\n", code)
		return int(code)
	}
	fmt.Println("setup-elevated: provisioning complete")
	return 0
}
