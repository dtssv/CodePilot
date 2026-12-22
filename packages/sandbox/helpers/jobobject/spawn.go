// Confined spawn: launch a command line under the restricted token inside
// the kill-on-close job. The launch sequence is create-suspended, assign,
// resume — assigning an already-running process races its own child
// creation, and a grandchild born before assignment would escape the job.
package main

import (
	"fmt"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32                  = windows.NewLazySystemDLL("kernel32.dll")
	procCreateProcessAsUserW  = advapi32.NewProc("CreateProcessAsUserW")
	procGetExitCodeProcess    = kernel32.NewProc("GetExitCodeProcess")
	procWaitForSingleObjectEx = kernel32.NewProc("WaitForSingleObjectEx")
)

// spawnConfined runs commandLine through cmd.exe /C under the restricted
// token, inside a fresh kill-on-close job, and returns the child's exit
// code. stdio is inherited from this process so piped capture upstream
// keeps working.
func spawnConfined(commandLine string, writeSids []*windows.SID, tempDir string) (int, error) {
	token, err := buildRestrictedToken(writeSids)
	if err != nil {
		return 0, fmt.Errorf("restricted token: %w", err)
	}
	// The confined child inherits this helper's environment block
	// (lpEnvironment NULL). A low-integrity process cannot write the user's
	// normal TEMP — it is DACL'd to the full user — so point TEMP/TMP at the
	// granted scratch directory before the spawn. os.Setenv on Windows goes
	// through SetEnvironmentVariableW, updating the real process environment
	// the child will inherit.
	if tempDir != "" {
		if err := os.Setenv("TEMP", tempDir); err != nil {
			return 0, fmt.Errorf("redirect TEMP: %w", err)
		}
		if err := os.Setenv("TMP", tempDir); err != nil {
			return 0, fmt.Errorf("redirect TMP: %w", err)
		}
	}
	defer windows.CloseHandle(windows.Handle(token))

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf("CreateJobObject: %w", err)
	}
	// The handle is intentionally never closed explicitly: process exit
	// closes it, and that close is the enforcement — the tree dies with us.
	var info jobobjectExtendedLimitInformation
	info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		return 0, fmt.Errorf("SetInformationJobObject: %w", err)
	}

	fullLine := "cmd.exe /C " + commandLine
	linePtr, err := windows.UTF16PtrFromString(fullLine)
	if err != nil {
		return 0, err
	}
	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput = windows.Handle(os.Stdin.Fd())
	si.StdOutput = windows.Handle(os.Stdout.Fd())
	si.StdErr = windows.Handle(os.Stderr.Fd())
	var pi windows.ProcessInformation
	r1, _, callErr := procCreateProcessAsUserW.Call(
		uintptr(token),
		0,
		uintptr(unsafe.Pointer(linePtr)),
		0, 0,
		uintptr(1), // inherit handles — the stdio triplet above
		uintptr(windows.CREATE_SUSPENDED),
		0, 0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("CreateProcessAsUserW: %v", callErr)
	}
	defer windows.CloseHandle(pi.Process)
	defer windows.CloseHandle(pi.Thread)

	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		windows.TerminateProcess(pi.Process, 1)
		return 0, fmt.Errorf("AssignProcessToJobObject: %w", err)
	}
	resumeThreads(pi.ProcessId)

	r1, _, _ = procWaitForSingleObjectEx.Call(uintptr(pi.Process), ^uintptr(0), 0)
	_ = r1
	var code uint32
	r1, _, err = procGetExitCodeProcess.Call(uintptr(pi.Process), uintptr(unsafe.Pointer(&code)))
	if r1 == 0 {
		return 0, fmt.Errorf("GetExitCodeProcess: %w", err)
	}
	return int(code), nil
}

// parseRunArgs splits the run subcommand: `--sid <sddl>` flags (repeatable)
// and an optional `--tempdir <path>` flag, then `--` then the command line.
func parseRunArgs(args []string) (sidStrings []string, tempDir string, commandLine string, err error) {
	var i int
	for i = 0; i < len(args); i++ {
		if args[i] == "--" {
			break
		}
		if args[i] == "--sid" && i+1 < len(args) {
			sidStrings = append(sidStrings, args[i+1])
			i++
			continue
		}
		if args[i] == "--tempdir" && i+1 < len(args) {
			tempDir = args[i+1]
			i++
			continue
		}
		return nil, "", "", fmt.Errorf("unexpected argument %q", args[i])
	}
	if i >= len(args) || args[i] != "--" || i+1 >= len(args) {
		return nil, "", "", fmt.Errorf("usage: codepilot-jobobject.exe run --sid <sddl> [--sid <sddl>...] [--tempdir <path>] -- <command>")
	}
	return sidStrings, tempDir, strings.Join(args[i+1:], " "), nil
}

// runConfined implements the `run` subcommand.
func runConfined(args []string) int {
	sidStrings, tempDir, commandLine, err := parseRunArgs(args)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		return 2
	}
	if len(sidStrings) == 0 {
		fmt.Fprintln(os.Stderr, "run: at least one --sid write capability is required")
		return 2
	}
	sids := make([]*windows.SID, 0, len(sidStrings))
	for _, sddl := range sidStrings {
		sid, err := windows.StringToSid(sddl)
		if err != nil {
			fmt.Fprintf(os.Stderr, "run: invalid capability SID %q: %v\n", sddl, err)
			return 1
		}
		sids = append(sids, sid)
	}
	code, err := spawnConfined(commandLine, sids, tempDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "run: %v\n", err)
		return 1
	}
	return code
}
