// codepilot-jobobject: Windows process-tree enforcement carrier.
//
// Creates a Job Object with KILL_ON_JOB_CLOSE, launches the command as a job
// member, waits, propagates the exit code. When this process exits — normally
// or by termination — the last job handle closes and the entire tree dies:
// the posix killpg equivalent for native Windows.
//
// Usage: codepilot-jobobject.exe -- <command-line>
// The command line runs through cmd.exe /C so shell syntax works unchanged.

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000

type jobobjectExtendedLimitInformation struct {
	BasicLimitInformation struct {
		PerProcessUserTimeLimit int64
		PerJobUserTimeLimit     int64
		LimitFlags              uint32
		MinimumWorkingSetSize   uintptr
		MaximumWorkingSetSize   uintptr
		ActiveProcessLimit      uint32
		Affinity                uintptr
		PriorityClass           uint32
		SchedulingClass         uint32
	}
	IoInfo struct {
		ReadOperationCount  uint64
		WriteOperationCount uint64
		OtherOperationCount uint64
		ReadTransferCount   uint64
		WriteTransferCount  uint64
		OtherTransferCount  uint64
	}
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "acl" {
		os.Exit(runAcl(args[1:]))
	}
	if len(args) > 0 && args[0] == "run" {
		os.Exit(runConfined(args[1:]))
	}
	// Split at the first "--": everything after it is the command line.
	sep := -1
	for i, a := range args {
		if a == "--" {
			sep = i
			break
		}
	}
	if sep < 0 || sep+1 >= len(args) {
		fmt.Fprintln(os.Stderr, "usage: codepilot-jobobject.exe -- <command>")
		os.Exit(2)
	}
	commandLine := strings.Join(args[sep+1:], " ")

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "jobobject: CreateJobObject: %v\n", err)
		os.Exit(1)
	}
	// The handle is intentionally never closed explicitly: process exit closes
	// it, and that close is the enforcement — the tree dies with us.
	var info jobobjectExtendedLimitInformation
	info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	if err != nil {
		fmt.Fprintf(os.Stderr, "jobobject: SetInformationJobObject: %v\n", err)
		os.Exit(1)
	}

	// Suspended creation, assign, then resume: assigning an already-running
	// process races its own child creation — a grandchild born before the
	// assignment escapes the job. CREATE_SUSPENDED closes that window.
	cmd := exec.Command("cmd.exe", "/C", commandLine)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_SUSPENDED,
	}
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "jobobject: start: %v\n", err)
		os.Exit(1)
	}

	// The process handle Go keeps inside cmd.Process is the same kernel object
	// we must assign — open a fresh handle by pid for the assignment instead.
	procHandle, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		uint32(cmd.Process.Pid),
	)
	if err != nil {
		fmt.Fprintf(os.Stderr, "jobobject: OpenProcess: %v\n", err)
		os.Exit(1)
	}
	defer windows.CloseHandle(procHandle)
	if err := windows.AssignProcessToJobObject(job, procHandle); err != nil {
		fmt.Fprintf(os.Stderr, "jobobject: AssignProcessToJobObject: %v\n", err)
		os.Exit(1)
	}

	// Resume every thread of the suspended child. cmd.exe starts single-threaded
	// at creation, so the initial thread is the only one to resume; enumerate it
	// through the snapshot API for correctness.
	resumeThreads(uint32(cmd.Process.Pid))

	waitErr := cmd.Wait()
	if waitErr == nil {
		os.Exit(0)
	}
	if exitErr, ok := waitErr.(*exec.ExitError); ok {
		os.Exit(exitErr.ExitCode())
	}
	fmt.Fprintf(os.Stderr, "jobobject: wait: %v\n", waitErr)
	os.Exit(1)
}

func resumeThreads(pid uint32) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ThreadEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Thread32First(snapshot, &entry); err != nil {
		return
	}
	for {
		if entry.OwnerProcessID == pid {
			threadHandle, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
			if err == nil {
				// Resume in a loop: a thread can be suspended more than once,
				// and each suspend needs its own resume.
				for {
					count, err := windows.ResumeThread(threadHandle)
					if err != nil || count <= 1 {
						break
					}
				}
				windows.CloseHandle(threadHandle)
			}
		}
		if err := windows.Thread32Next(snapshot, &entry); err != nil {
			break
		}
	}
}
