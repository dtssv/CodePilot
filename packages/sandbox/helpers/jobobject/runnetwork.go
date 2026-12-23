// Network-confined spawn: the two-level launch the identity model forces.
// WFP binds confinement to the sandbox account's SID, so the confined command
// must run AS that account — but CreateProcessWithLogonW cannot apply a
// restricted token (the secondary-logon service owns token creation), and
// LogonUserW would demand TCB privilege the launcher does not have. The shape
// that works without either (the same one codex's runner architecture uses):
// this outer stage, running as the main user, spawns a second copy of this
// helper as the sandbox account; the inner copy is the ordinary `run` verb,
// which applies the restricted-token filesystem confinement to itself and the
// command. Network confinement rides the account identity; filesystem
// confinement rides the token, exactly the orthogonal split in the evidence.

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procCreateProcessWithLogonW = advapi32.NewProc("CreateProcessWithLogonW")

// runNetworkConfined implements the `run-net` subcommand: same arguments as
// `run`, executed as the sandbox account with network confinement in force.
func runNetworkConfined(args []string) int {
	secDir, err := secretsDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: secrets dir: %v\n", err)
		return 1
	}
	// The readiness marker is the proof the WFP policy committed. Launching
	// without it would run the command as the sandbox account with UNCONFINED
	// network — the worst of both postures — so the helper itself refuses,
	// independent of what any caller believes about provisioning state.
	marker := filepath.Join(secDir, fmt.Sprintf("provisioned-v%d", setupVersion))
	if _, err := os.Stat(marker); err != nil {
		fmt.Fprintln(os.Stderr, "run-net: network confinement is not provisioned (no readiness marker); refusing to launch with unconfined egress")
		return 1
	}
	account, password, err := loadSecrets(secDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: sandbox credential unavailable (provision first): %v\n", err)
		return 1
	}
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: resolve self: %v\n", err)
		return 1
	}
	// --setenv NAME=VALUE pairs are an outer-stage concern: the environment
	// must be in place before the logon spawn so it rides the whole process
	// chain into the confined command (the lpEnvironment-NULL inheritance
	// contract at every hop). They are stripped from the forwarded arguments
	// because the inner `run` parser does not know them.
	var envPairs []string
	var forward []string
	pastSeparator := false
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			pastSeparator = true
		}
		if !pastSeparator && args[i] == "--setenv" && i+1 < len(args) {
			envPairs = append(envPairs, args[i+1])
			i++
			continue
		}
		forward = append(forward, args[i])
	}
	for _, pair := range envPairs {
		name, value, found := strings.Cut(pair, "=")
		if !found || name == "" {
			fmt.Fprintf(os.Stderr, "run-net: malformed --setenv %q\n", pair)
			return 2
		}
		if err := os.Setenv(name, value); err != nil {
			fmt.Fprintf(os.Stderr, "run-net: setenv %s: %v\n", name, err)
			return 1
		}
	}
	// The inner stage is the plain confined-spawn verb with the arguments
	// forwarded — re-quoted where a value contains spaces, because joining
	// os.Args loses the original argv boundary and the inner stage re-parses
	// flags from the command line. The command tail after "--" is exempt by
	// construction: the inner parser joins it back into one line regardless.
	quoted := make([]string, 0, len(forward))
	pastSep := false
	for _, a := range forward {
		if a == "--" {
			pastSep = true
		}
		if !pastSep && strings.ContainsAny(a, " 	") {
			a = "\"" + a + "\""
		}
		quoted = append(quoted, a)
	}
	innerLine := "\"" + self + "\" run " + strings.Join(quoted, " ")
	return spawnAsAccount(account, password, innerLine)
}

// spawnAsAccount launches commandLine as the given local account with stdio
// inherited, inside a kill-on-close job, and propagates the exit code.
func spawnAsAccount(account, password, commandLine string) int {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: CreateJobObject: %v\n", err)
		return 1
	}
	if err := configureJobLimits(job); err != nil {
		fmt.Fprintf(os.Stderr, "run-net: SetInformationJobObject: %v\n", err)
		return 1
	}

	userPtr, err := windows.UTF16PtrFromString(account)
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: %v\n", err)
		return 1
	}
	domainPtr, err := windows.UTF16PtrFromString(".")
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: %v\n", err)
		return 1
	}
	passPtr, err := windows.UTF16PtrFromString(password)
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: %v\n", err)
		return 1
	}
	linePtr, err := windows.UTF16PtrFromString(commandLine)
	if err != nil {
		fmt.Fprintf(os.Stderr, "run-net: %v\n", err)
		return 1
	}
	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput = windows.Handle(os.Stdin.Fd())
	si.StdOutput = windows.Handle(os.Stdout.Fd())
	si.StdErr = windows.Handle(os.Stderr.Fd())
	var pi windows.ProcessInformation
	r1, _, callErr := procCreateProcessWithLogonW.Call(
		uintptr(unsafe.Pointer(userPtr)),
		uintptr(unsafe.Pointer(domainPtr)),
		uintptr(unsafe.Pointer(passPtr)),
		0, // LOGON flags: no profile load — the jail does not need a hive
		0,
		uintptr(unsafe.Pointer(linePtr)),
		uintptr(windows.CREATE_SUSPENDED|windows.CREATE_NO_WINDOW|windows.CREATE_UNICODE_ENVIRONMENT),
		0,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r1 == 0 {
		fmt.Fprintf(os.Stderr, "run-net: CreateProcessWithLogonW: %v\n", callErr)
		return 1
	}
	defer windows.CloseHandle(pi.Process)
	defer windows.CloseHandle(pi.Thread)

	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		windows.TerminateProcess(pi.Process, 1)
		fmt.Fprintf(os.Stderr, "run-net: AssignProcessToJobObject: %v\n", err)
		return 1
	}
	resumeThreads(pi.ProcessId)

	r1, _, _ = procWaitForSingleObjectEx.Call(uintptr(pi.Process), ^uintptr(0), 0)
	_ = r1
	var code uint32
	r1, _, err = procGetExitCodeProcess.Call(uintptr(pi.Process), uintptr(unsafe.Pointer(&code)))
	if r1 == 0 {
		fmt.Fprintf(os.Stderr, "run-net: GetExitCodeProcess: %v\n", err)
		return 1
	}
	return int(code)
}
